import { IDisposable, IMessage, MessageType, CorvinaPages, PreauthorizedCreditTransactionInDTO, TransactionsAuthorizationDialogResponse, missingInitField } from "./common";
import { UrlWatcher } from "./hrefwatcher";
import { ITheme } from "./ITheme";
import { AppHighlightPayload, AppPlanCommandPayload, AppPlanDecisionPayload, AppPlanHandlers, AppPlanHistory, AppPlanHistoryPayload, AppPlanResult, AppPlanResultPayload, cleanPlanHistory, cleanPlanResult } from "./appPlans";
import { APP_TOOLS_PROTOCOL, AppTool, AppToolCallPayload, AppToolCancelPayload, AppToolResultPayload, AppToolsContext, AppToolsSetPayload, cleanContext, errorText, invalidToolReason, toolDefinition } from "./appTools";


export enum CorvinaConnectEventType {
    ORGANIZATION_ID_CHANGED = "ORGANIZATION_ID_CHANGED",
    ORGANIZATION_RESOURCE_ID_CHANGED = "ORGANIZATION_RESOURCE_ID_CHANGED",
    JWT_CHANGED = "JWT_CHANGED",
    USER_CHANGED = "USER_CHANGED",
    THEME_CHANGED = "THEME_CHANGED",
    BRAND_NAME_CHANGED = "BRAND_NAME_CHANGED",
    IFRAME_HREF_CHANGED = "IFRAME_HREF_CHANGED",
    TRANSACTIONS_AUTHORIZATION_RESPONSE = "TRANSACTIONS_AUTHORIZATION_RESPONSE",
    USER_PREFERENCE_GET_REQUEST = "USER_PREFERENCE_GET_REQUEST",
    USER_PREFERENCE_GET_RESPONSE = "USER_PREFERENCE_GET_RESPONSE",
    USER_PREFERENCE_SET_REQUEST = "USER_PREFERENCE_SET_REQUEST",
    USER_PREFERENCE_SET_RESPONSE = "USER_PREFERENCE_SET_RESPONSE",
}

/** The origin the host's messages come from, or undefined when `corvinaHost` is "*" (no origin to check). */
const hostOrigin = (corvinaHost: string, currentWindow: Window): string | undefined => {
    if (corvinaHost === "*") {
        return undefined;
    }
    if (corvinaHost === "/") {
        return currentWindow.location.origin;
    }
    try {
        return new URL(corvinaHost).origin;
    } catch {
        return corvinaHost;
    }
}

/** Only the host may talk to the app: not other iframes in the page, nor the app's own window when it is not the host. */
const isFromHost = (event: MessageEvent, corvinaHostWindow: Window, corvinaHost: string, currentWindow: Window): boolean => {
    const origin = hostOrigin(corvinaHost, currentWindow);
    return event.source === corvinaHostWindow && (origin === undefined || event.origin === origin);
}

const initHandshake = ({ currentWindow, corvinaHostWindow, corvinaHost, timeoutMs }: { currentWindow: Window, corvinaHostWindow: Window, corvinaHost: string, timeoutMs: number }): Promise<CorvinaConnect> => {
    return new Promise((resolve, reject) => {
        let timeout: ReturnType<typeof setTimeout> | undefined;

        const stop = () => {
            clearTimeout(timeout);
            currentWindow.removeEventListener("message", handleInitResponse, false);
        };

        // listen for message from Corvina parent window, that message will contain the context information such as JWT, organizationId and corvinaHost
        const handleInitResponse = (event: MessageEvent<IMessage>) => {
            const message: IMessage = event.data;

            if (message?.type !== MessageType.CORVINA_CONNECT_INIT_RESPONSE || !isFromHost(event, corvinaHostWindow, corvinaHost, currentWindow)) {
                return;
            }

            console.debug("CorvinaConnect: onMessage", event.data);
            stop();

            try {
                // a malformed response (no payload) rejects too: the constructor reports the first missing field
                const { corvinaDomain, jwt, username, organizationId, organizationResourceId, defaultStandardTime, theme, brandName } = message.payload ?? {};
                resolve(new CorvinaConnect({ jwt, username, organizationId, organizationResourceId, corvinaHost, corvinaDomain, theme, defaultStandardTime, currentWindow, corvinaHostWindow, brandName }));
            } catch (error) {
                // e.g. no jwt for this origin: fail now, not at the timeout
                reject(error);
            }
        };

        try {
            currentWindow.addEventListener("message", handleInitResponse);
            timeout = setTimeout(() => {
                stop();
                reject("Create timeout reached");
            }, timeoutMs);

            // postMessage to Corvina parent window
            corvinaHostWindow?.postMessage({ type: MessageType.CORVINA_CONNECT_INIT }, corvinaHost);
        } catch (error) {
            stop();
            reject(error);
        }
    })
}

export class CorvinaConnect implements IDisposable {
    private _jwt: string;
    private _username: string;
    private _organizationId: string;
    private _organizationResourceId: string;
    private _corvinaHost: string;
    private _corvinaDomain: string;
    private _theme: ITheme | undefined;
    private _defaultStandardTime: any;
    private _corvinaHostWindow: Window;
    private _eventCallback: { [key: string]: ((value: any) => void)[] } = {};
    private _onMessageRef: (event: MessageEvent<IMessage>) => void;
    private _brandName: string;
    private _href: string | undefined;
    private _urlWatcher: UrlWatcher | undefined;
    private static _instance: CorvinaConnect | undefined;
    private static _pendingInstance: Promise<CorvinaConnect> | undefined;
    private _window: Window;
    /** The tools published with publishTools, by name. */
    private _tools = new Map<string, AppTool>();
    /** The calls still running, by callId, to stop them when the host cancels. */
    private _toolCalls = new Map<string, AbortController>();
    /** What the app does with the decisions on its plans (handlePlans). */
    private _planHandlers: AppPlanHandlers | undefined;

    public constructor({ jwt, username, organizationId, organizationResourceId, corvinaHost, corvinaDomain, theme, brandName, defaultStandardTime, currentWindow, corvinaHostWindow }: { jwt: string, username: string, organizationId: string, organizationResourceId: string, corvinaHost: string, corvinaDomain: string, theme?: ITheme, brandName: string, defaultStandardTime: any, currentWindow ?: Window, corvinaHostWindow: Window }) {

        const missing = missingInitField({ jwt, username, organizationId, organizationResourceId, corvinaDomain });
        if (missing) {
            throw new Error(missing);
        }

        if (!corvinaHost) {
            throw new Error('CorvinaHost is required');
        }

        if (!corvinaHostWindow) {
            throw new Error('CorvinaHostWindow is required');
        }

        this._jwt = jwt;
        this._username = username;
        this._organizationId = organizationId;
        this._organizationResourceId = organizationResourceId;
        this._corvinaHost = corvinaHost;
        this._corvinaDomain = corvinaDomain;
        this._theme = theme;
        this._defaultStandardTime = defaultStandardTime;
        this._corvinaHostWindow = corvinaHostWindow;
        this._brandName = brandName;
        this._window = currentWindow || window;

        this._eventCallback = Object.keys(CorvinaConnectEventType).reduce((acc: any, key: string) => {
            acc[key] = [];
            return acc;
        }, {});

        // listener on postMessage from Corvina parent window
        this._onMessageRef = this.onMessage.bind(this);
        this._window.addEventListener("message", this._onMessageRef);
    }

    static dispose() {
        if (CorvinaConnect._instance) {
            CorvinaConnect._instance.dispose();

            CorvinaConnect._instance = undefined;
        }
    }

    dispose() {
        // the host must not keep calling tools of an app that is gone
        if (this._tools.size) {
            this.publishTools([]);
        }
        for (const controller of this._toolCalls.values()) {
            controller.abort();
        }
        this._toolCalls.clear();
        this._planHandlers = undefined;
        this._window.removeEventListener("message", this._onMessageRef);
        this._urlWatcher?.dispose();
        this._urlWatcher = undefined;
    }

    get jwt(): string {
        return this._jwt;
    }

    get username(): string {
        return this._username;
    }

    get organizationId(): string {
        return this._organizationId;
    }

    get organizationResourceId(): string | undefined {
        return this._organizationResourceId;
    }

    get corvinaHost(): string {
        return this._corvinaHost;
    }

    get corvinaDomain(): string {
        return this._corvinaDomain;
    }

    get theme(): ITheme | undefined {
        return this._theme;
    }

    get defaultStandardTime(): any {
        return this._defaultStandardTime;
    }

    get brandName(): string {
        return this._brandName;
    }

    private onMessage(event: MessageEvent<IMessage>) {

        if (!isFromHost(event, this._corvinaHostWindow, this._corvinaHost, this._window)) {
            return;
        }

        console.debug("CorvinaConnect: onMessage", event.data);

        switch (event.data.type) {
            case MessageType.USER_CHANGED:
                this.onUserChanged(event);
                break;
            case MessageType.JWT_CHANGED:
                this.onJwtChanged(event);
                break;
            case MessageType.ORGANIZATION_ID_CHANGED:
                this.onOrganizationIdChanged(event);
                break;
            case MessageType.ORGANIZATION_RESOURCE_ID_CHANGED:
                this.onOrganizationResourceIdChanged(event);
                break;
            case MessageType.THEME_CHANGED:
                this.onThemeChanged(event);
                break;
            case MessageType.BRAND_NAME_CHANGED:
                this.onBrandNameChanged(event)
                break
            case MessageType.IFRAME_HREF_CHANGED:
                this.onIframeHrefChanged(event);
                break;
            case MessageType.TRANSACTIONS_AUTHORIZATION_RESPONSE:
                this.onPreauthorizedTransactionResponse(event);
                break;
            case MessageType.USER_PREFERENCE_GET_RESPONSE:
                this.onUserPreferenceGetResponse(event);
                break;
            case MessageType.USER_PREFERENCE_SET_RESPONSE:
                this.onUserPreferenceSetResponse(event);
                break;
            case MessageType.WEBMCP_TOOL_CALL:
                void this.onToolCall(event.data.payload);
                break;
            case MessageType.WEBMCP_TOOL_CANCEL:
                this.onToolCancel(event.data.payload);
                break;
            case MessageType.ASSISTANT_PLAN_DECISION:
                void this.onPlanDecision(event.data.payload);
                break;
            case MessageType.ASSISTANT_PLAN_UNDO:
                void this.onPlanCommand(event.data.payload, "undo");
                break;
            case MessageType.ASSISTANT_PLAN_REDO:
                void this.onPlanCommand(event.data.payload, "redo");
                break;
            case MessageType.ASSISTANT_HIGHLIGHT:
                this.onHighlight(event.data.payload);
                break;
            default:
                break;
        }
    }

    private onThemeChanged(event: MessageEvent<IMessage>) {
        this._theme = event.data.payload.theme;

        for (const callback of this._eventCallback[CorvinaConnectEventType.THEME_CHANGED]) {
            callback(this._theme);
        }
    }

    private onBrandNameChanged(event: MessageEvent<IMessage>) {
        this._brandName = event.data.payload.brandName;

        for (const callback of this._eventCallback[CorvinaConnectEventType.BRAND_NAME_CHANGED]) {
            callback(this._brandName);
        }
    }

    private onUserChanged(event: MessageEvent<IMessage>) {
        this._username = event.data.payload.username;

        for (const callback of this._eventCallback[CorvinaConnectEventType.USER_CHANGED]) {
            callback(this._username);
        }
    }

    private onJwtChanged(event: MessageEvent<IMessage>) {
        this._jwt = event.data.payload.jwt;

        for (const callback of this._eventCallback[CorvinaConnectEventType.JWT_CHANGED]) {
            callback(this._jwt);
        }
    }

    private onOrganizationIdChanged(event: MessageEvent<IMessage>) {
        this._organizationId = event.data.payload.organizationId;

        for (const callback of this._eventCallback[CorvinaConnectEventType.ORGANIZATION_ID_CHANGED]) {
            callback(this._organizationId);
        }
    }

    private onOrganizationResourceIdChanged(event: MessageEvent<IMessage>) {
        this._organizationResourceId = event.data.payload.organizationResourceId;

        for (const callback of this._eventCallback[CorvinaConnectEventType.ORGANIZATION_RESOURCE_ID_CHANGED]) {
            callback(this._organizationResourceId);
        }
    }

    private onIframeHrefChanged(event: MessageEvent<IMessage>) {
        for (const callback of this._eventCallback[CorvinaConnectEventType.IFRAME_HREF_CHANGED]) {
            callback(event.data.payload);
        }
    }

    private onPreauthorizedTransactionResponse(event: MessageEvent<IMessage>) {
        for (const callback of this._eventCallback[CorvinaConnectEventType.TRANSACTIONS_AUTHORIZATION_RESPONSE]) {
            callback(event.data.payload as TransactionsAuthorizationDialogResponse);
        }
    }

    private onUserPreferenceGetResponse(event: MessageEvent<IMessage>) {
        for (const callback of this._eventCallback[CorvinaConnectEventType.USER_PREFERENCE_GET_RESPONSE]) {
            callback(event.data.payload);
        }
    }

    private onUserPreferenceSetResponse(event: MessageEvent<IMessage>) {
        for (const callback of this._eventCallback[CorvinaConnectEventType.USER_PREFERENCE_SET_RESPONSE]) {
            callback(event.data.payload);
        }
    }

    public off(event: CorvinaConnectEventType, callback?: (value: any) => void) {
        if (!event) {
            throw new Error("Event name is required");
        }

        if (callback) {
            this._eventCallback[event] = this._eventCallback[event].filter((cb) => cb !== callback);
        } else {
            this._eventCallback[event] = [];
        }
    }

    public on(event: CorvinaConnectEventType, callback: (value: any) => void) : ((value: any) => void) {
        if (!event) {
            throw new Error("Event name is required");
        }
        if (!Object.values(CorvinaConnectEventType).includes(event)) {
            throw new Error("Event name is not valid");
        }
        if (!callback) {
            throw new Error("Callback is required")
        }

        this._eventCallback[event].push(callback);

        return callback;
    }

    public navigateTo(page: string | CorvinaPages) { 
        if (!page) {
            throw new Error("Path is required");
        }
        
        const message = {
            type: MessageType.CORVINA_NAVIGATE,
            payload: {
                page
            }
        } as IMessage
        this._corvinaHostWindow.postMessage(message, this._corvinaHost);
    }

    /**
     * Publishes the app's tools for Corvina's AI assistant, replacing the ones published before:
     * send the complete list every time the page changes, and an empty list to withdraw them.
     * The host registers them for the agents and sends each call here; `context` says where the
     * user is. A tool that is not valid throws, and nothing is published.
     */
    public publishTools(tools: AppTool[], context: AppToolsContext = {}) {
        const names = new Set<string>();
        for (const tool of tools) {
            const reason = invalidToolReason(tool);
            if (reason) {
                throw new Error(`CorvinaConnect: ${reason}`);
            }
            if (names.has(tool.name)) {
                throw new Error(`CorvinaConnect: tool ${tool.name} is published twice`);
            }
            names.add(tool.name);
        }

        const payload: AppToolsSetPayload = {
            protocol: APP_TOOLS_PROTOCOL,
            tools: tools.map(toolDefinition),
            context: cleanContext(context),
        };
        // sent first: when it cannot be sent (e.g. a function in an inputSchema), the host keeps the tools published
        // before, and so does the app
        this._corvinaHostWindow.postMessage({ type: MessageType.WEBMCP_TOOLS_SET, payload } as IMessage, this._corvinaHost);
        this._tools = new Map(tools.map((tool) => [tool.name, tool]));
    }

    private async onToolCall(call: AppToolCallPayload) {
        if (call?.protocol !== APP_TOOLS_PROTOCOL || typeof call.callId !== "string") {
            return;
        }

        const reply = (result: Omit<AppToolResultPayload, "protocol" | "callId">) => {
            const payload: AppToolResultPayload = { protocol: APP_TOOLS_PROTOCOL, callId: call.callId, ...result };
            try {
                this._corvinaHostWindow.postMessage({ type: MessageType.WEBMCP_TOOL_RESULT, payload } as IMessage, this._corvinaHost);
            } catch (error) {
                // postMessage cannot copy the output (e.g. it holds a function): report that instead
                const failed: AppToolResultPayload = { protocol: APP_TOOLS_PROTOCOL, callId: call.callId, ok: false, error: `the result of ${call.name} cannot be sent: ${errorText(error)}` };
                this._corvinaHostWindow.postMessage({ type: MessageType.WEBMCP_TOOL_RESULT, payload: failed } as IMessage, this._corvinaHost);
            }
        };

        const tool = this._tools.get(call.name);
        if (!tool) {
            reply({ ok: false, error: `the app has no tool ${call.name} now` });
            return;
        }

        const controller = new AbortController();
        this._toolCalls.set(call.callId, controller);
        try {
            const output = await tool.execute(call.input ?? {}, controller.signal);
            if (!controller.signal.aborted) {
                reply({ ok: true, output });
            }
        } catch (error) {
            if (!controller.signal.aborted) {
                reply({ ok: false, error: errorText(error) });
            }
        } finally {
            this._toolCalls.delete(call.callId);
        }
    }

    private onToolCancel(cancel: AppToolCancelPayload) {
        if (cancel?.protocol !== APP_TOOLS_PROTOCOL) {
            return;
        }
        this._toolCalls.get(cancel.callId)?.abort();
    }

    /**
     * Sets what the app does when the user accepts, blocks, undoes or redoes one of its plans in Corvina's assistant
     * panel (see appPlans.ts); undefined removes it. A tool proposes a plan by returning `planProposal(...)`.
     */
    public handlePlans(handlers: AppPlanHandlers | undefined) {
        this._planHandlers = handlers;
    }

    /** Tells the host that the app dropped a plan without a decision (`expired`), e.g. because the user changed the draft. */
    public sendPlanResult(result: AppPlanResult) {
        const clean = cleanPlanResult(result);
        if (!clean) {
            throw new Error(`CorvinaConnect: invalid plan result ${JSON.stringify(result)}`);
        }
        this.postPlanResult(clean);
    }

    /** Tells the host whether a plan can be undone or redone now, so the panel enables its buttons. */
    public publishPlanHistory(history: AppPlanHistory) {
        const clean = cleanPlanHistory(history);
        if (!clean) {
            throw new Error(`CorvinaConnect: invalid plan history ${JSON.stringify(history)}`);
        }
        const payload: AppPlanHistoryPayload = { protocol: APP_TOOLS_PROTOCOL, ...clean };
        this._corvinaHostWindow.postMessage({ type: MessageType.ASSISTANT_PLAN_HISTORY, payload } as IMessage, this._corvinaHost);
    }

    private postPlanResult(result: AppPlanResult) {
        const payload: AppPlanResultPayload = { protocol: APP_TOOLS_PROTOCOL, ...result };
        this._corvinaHostWindow.postMessage({ type: MessageType.ASSISTANT_PLAN_RESULT, payload } as IMessage, this._corvinaHost);
    }

    /** Runs a handler and answers with its result; a missing handler, an error or a result that is not valid is `failed`. */
    private async answerPlan(planId: string, run: (handlers: AppPlanHandlers) => AppPlanResult | Promise<AppPlanResult>) {
        let result: AppPlanResult;
        try {
            if (!this._planHandlers) {
                throw new Error("the app does not handle plans now");
            }
            const answer = cleanPlanResult(await run(this._planHandlers));
            if (!answer || answer.planId !== planId) {
                throw new Error(`the app gave no valid result for the plan ${planId}`);
            }
            result = answer;
        } catch (error) {
            result = { planId, status: "failed", reason: errorText(error) };
        }
        this.postPlanResult(result);
    }

    private async onPlanDecision(payload: AppPlanDecisionPayload) {
        if (payload?.protocol !== APP_TOOLS_PROTOCOL || typeof payload.planId !== "string" || (payload.decision !== "accept" && payload.decision !== "block")) {
            return;
        }
        await this.answerPlan(payload.planId, (handlers) => handlers.decide(payload.planId, payload.decision));
    }

    private async onPlanCommand(payload: AppPlanCommandPayload, command: "undo" | "redo") {
        if (payload?.protocol !== APP_TOOLS_PROTOCOL || typeof payload.planId !== "string") {
            return;
        }
        await this.answerPlan(payload.planId, (handlers) => handlers[command](payload.planId));
    }

    private onHighlight(payload: AppHighlightPayload) {
        if (payload?.protocol !== APP_TOOLS_PROTOCOL || (payload.target !== null && typeof payload.target !== "string")) {
            return;
        }
        try {
            this._planHandlers?.highlight?.(payload.target);
        } catch (error) {
            console.error(`CorvinaConnect: highlight failed: ${errorText(error)}`);
        }
    }

    static async create({ corvinaHost, currentWindow, corvinaHostWindow, timeoutMs }: { corvinaHost: string, currentWindow?: Window, corvinaHostWindow?: Window, timeoutMs?: number }): Promise<CorvinaConnect> {

        currentWindow = currentWindow || window;

        if (this._instance) {
            return this._instance;
        }

        // concurrent calls share one handshake
        if (!this._pendingInstance) {
            corvinaHostWindow = corvinaHostWindow || currentWindow.parent.window;

            this._pendingInstance = initHandshake({ currentWindow, corvinaHostWindow, corvinaHost, timeoutMs: timeoutMs ?? 5000 })
                .then((instance) => (this._instance = instance))
                .finally(() => {
                    this._pendingInstance = undefined;
                });
        }

        return this._pendingInstance;
    }

    enableNavigationSync(filterNewHref : (newHref: string) => string = (newHref) => newHref) {
        // initialize appHref
        this._href = this._window.location.href;
    
        this._urlWatcher = new UrlWatcher(( {type} ) => {
          const newHref = filterNewHref(this._window.location.href);
          if (newHref !== this._href) {
            const message: IMessage = {
              type: MessageType.IFRAME_HREF_CHANGED,
              payload: {
                href: newHref,
                type
              },
            }
            this._corvinaHostWindow.postMessage(message, this._corvinaHost);
          }
        }, this._window);  
      }
    
    disableNavigationSync() {
        this._urlWatcher?.dispose();
        this._urlWatcher = undefined;
    }

    promptPreauthorizedTransactionAuthorization(dto: PreauthorizedCreditTransactionInDTO[]) {
        const message = {
            type: MessageType.TRANSACTIONS_AUTHORIZATION_REQUEST,
            payload: dto
        } as IMessage;
        this._corvinaHostWindow.postMessage(message, this._corvinaHost);
    }

    setUserPreference(key: string, value: string, timeoutMs: number = 10000) : Promise<void> {
        const message = {
            type: MessageType.USER_PREFERENCE_SET_REQUEST,
            payload: {
                key,
                value
            }
        } as IMessage;

        const p = new Promise<void>((resolve, reject) => {
            const callback = this.on(CorvinaConnectEventType.USER_PREFERENCE_SET_RESPONSE, (response: {key: string, value?: string}) => {
                if (response.key === key) {
                    this.off(CorvinaConnectEventType.USER_PREFERENCE_SET_RESPONSE, callback);
                    resolve();
                }
            });
            if (timeoutMs) {
                setTimeout(() => {
                    reject(new Error(`Timeout reached waiting for user preference ${key} response`));
                }
                , timeoutMs);
            }
        });

        this._corvinaHostWindow.postMessage(message, this._corvinaHost);

        return p;
    }

    public getUserPreference(key: string, timeoutMs: number = 10000) : Promise<string|undefined> {
        const message = {
            type: MessageType.USER_PREFERENCE_GET_REQUEST,
            payload: {
                key
            }
        } as IMessage;

        const p = new Promise<string|undefined>((resolve, reject) => {
            const callback = this.on(CorvinaConnectEventType.USER_PREFERENCE_GET_RESPONSE, (response: {key: string, value?: string}) => {
                if (response.key === key) {
                    this.off(CorvinaConnectEventType.USER_PREFERENCE_GET_RESPONSE, callback);
                    resolve(response.value);
                }
            });
            if (timeoutMs) {
                setTimeout(() => {
                    reject(new Error(`Timeout reached waiting for user preference ${key} response`));
                }
                , timeoutMs);
            }
        });

        this._corvinaHostWindow.postMessage(message, this._corvinaHost);

        return p;
    }

}