import { CorvinaPages, IDisposable, IJwtApp, IJwtAppMap, IMessage, MessageType, missingInitField } from "./common";
import { UrlWatcher } from "./hrefwatcher";
import { ITheme } from "./ITheme";
import { AppHighlightPayload, AppPlanCommandPayload, AppPlanDecision, AppPlanDecisionPayload, AppPlanHistory, AppPlanHistoryPayload, AppPlanResult, AppPlanResultPayload, cleanPlanHistory, cleanPlanResult } from "./appPlans";
import { APP_TOOLS_PROTOCOL, AppToolCallPayload, AppToolCancelPayload, AppToolDefinition, AppToolResultPayload, AppToolsContext, AppToolsSetPayload, cleanContext, errorText, invalidToolReason, toolDefinition } from "./appTools";

/** The id prefix of the iframes of the apps this host talks to. */
const APP_IFRAME_ID_PREFIX = "corvina-app-connect-";

/** How long a tool call may take before the host gives up on it, by default. */
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60000;

/** The tools an app published, as the host passes them on. */
export interface AppToolsState {
  tools: AppToolDefinition[];
  context: AppToolsContext;
}

/** Called with an app's origin and its tools, each time the app publishes them; an empty list means withdrawn. */
export type AppToolsListener = (origin: string, state: AppToolsState) => void;

export interface AppToolCallOptions {
  /** Aborting it cancels the call in the app too. */
  signal?: AbortSignal;
  /** Default 60 seconds. 0 waits without limit. */
  timeoutMs?: number;
}

interface PendingToolCall {
  origin: string;
  /** The window the call went to: only it can answer. */
  source: MessageEventSource;
  resolve(output: unknown): void;
  reject(error: Error): void;
}

/** How long the app may take to answer a decision, an undo or a redo, by default. */
const DEFAULT_PLAN_TIMEOUT_MS = 15000;

/** Called with an app's origin and the state of one of its plans: answers, and plans the app dropped (`expired`). */
export type AppPlanResultListener = (origin: string, result: AppPlanResult) => void;

/** Called with an app's origin each time the app says what can be undone or redone. */
export type AppPlanHistoryListener = (origin: string, history: AppPlanHistory) => void;

export interface AppPlanRequestOptions {
  /** Default 15 seconds. */
  timeoutMs?: number;
}

interface PendingPlanRequest {
  origin: string;
  /** The window the request went to: only it can answer. */
  source: MessageEventSource;
  resolve(result: AppPlanResult): void;
  reject(error: Error): void;
}

let toolCallCounter = 0;
const newCallId = () => `${Date.now().toString(36)}-${++toolCallCounter}-${Math.random().toString(36).slice(2, 10)}`;

/** The origin of `url`, relative to the page; `undefined` when it has none to compare (e.g. no `src`). */
function originOf(url: string): string | undefined {
  try {
    const origin = new URL(url, window.location.href).origin;
    return origin === "null" ? undefined : origin;
  } catch {
    return undefined;
  }
}

export class CorvinaHost implements IDisposable {
  private _jwtApp: IJwtAppMap;
  private _username: string;
  private _organizationId: string;
  private _organizationResourceId: string;
  private _corvinaHost: string;
  private _corvinaDomain: string;
  private _theme: ITheme | undefined;
  private _defaultStandardTime: any;
  private _onMessageRef: (event: MessageEvent<IMessage>) => void;
  private _onNavigateCallback:
    | ((input: { page: string | CorvinaPages }) => void)
    | undefined;
  private _brandName: string;
  private _onIFrameHrefChanged: ((href: string) => void) | undefined;
  private _urlWatcher: UrlWatcher | undefined;
  private _appHref: string | undefined;
  private _onPreauthorizedTransactionAuthorizationRequestCallback: ((event: MessageEvent<IMessage>) => void) | undefined;
  private _onUserPreferenceSetRequestCallback: ((event: MessageEvent<IMessage>) => Promise<void>) | undefined;
  private _onUserPreferenceGetRequestCallback: ((event: MessageEvent<IMessage>) => Promise<{key: string, value: string}>) | undefined;
  // a CorvinaConnect in this same window completed the handshake (an app rendered in the page, not in an iframe)
  private _hasSameWindowClient = false;
  // the tools each app published, by origin, with the window to send their calls to. When two windows of the same
  // origin publish, the last one is used (see onAppToolsSet)
  private _appTools = new Map<string, { state: AppToolsState; source: MessageEventSource }>();
  private _appToolsListeners = new Set<AppToolsListener>();
  private _pendingToolCalls = new Map<string, PendingToolCall>();
  // decisions, undos and redos waiting for the app's answer, by origin and plan id
  private _pendingPlanRequests = new Map<string, PendingPlanRequest>();
  private _planResultListeners = new Set<AppPlanResultListener>();
  private _planHistoryListeners = new Set<AppPlanHistoryListener>();

  private constructor({
    jwtApp,
    username,
    organizationId,
    organizationResourceId,
    corvinaHost,
    corvinaDomain,
    theme,
    defaultStandardTime,
    brandName,
  }: {
    jwtApp: IJwtAppMap;
    username: string;
    organizationId: string;
    organizationResourceId: string;
    corvinaHost: string;
    corvinaDomain: string;
    theme?: ITheme;
    defaultStandardTime: any;
    brandName: string;
  }) {
    this._jwtApp = jwtApp;
    this._username = username;
    this._organizationId = organizationId;
    this._organizationResourceId = organizationResourceId;
    this._corvinaHost = corvinaHost;
    this._corvinaDomain = corvinaDomain;
    this._theme = theme;
    this._defaultStandardTime = defaultStandardTime;
    this._onMessageRef = this.onMessage.bind(this);
    this._brandName = brandName;
    window.addEventListener("message", this._onMessageRef);
  }

  dispose() {
    window.removeEventListener("message", this._onMessageRef);
    for (const call of Array.from(this._pendingToolCalls.values())) {
      call.reject(new Error("CorvinaHost: disposed"));
    }
    this._pendingToolCalls.clear();
    for (const request of Array.from(this._pendingPlanRequests.values())) {
      request.reject(new Error("CorvinaHost: disposed"));
    }
    this._pendingPlanRequests.clear();
    this._planResultListeners.clear();
    this._planHistoryListeners.clear();
    this._appTools.clear();
    this._appToolsListeners.clear();
    this._urlWatcher?.dispose();
    this._urlWatcher = undefined;
  }

  onNavigate(callback: (input: { page: string | CorvinaPages }) => void): void {
    this._onNavigateCallback = callback;
  }

  onPreauthorizedTransactionAuthorizationRequest(callback: (event: MessageEvent<IMessage>) => void): void {
    this._onPreauthorizedTransactionAuthorizationRequestCallback = callback;
  }

  onUserPreferenceSetRequest(callback: (event: MessageEvent<IMessage>) => Promise<void>): void {
    this._onUserPreferenceSetRequestCallback = callback;
  }

  onUserPreferenceGetRequest(callback: (event: MessageEvent<IMessage>) => Promise<{key: string, value: string}>): void {
    this._onUserPreferenceGetRequestCallback = callback;
  }

  setJwtApp(jwtApp: IJwtApp) {
    const message: IMessage = {
      type: MessageType.JWT_CHANGED,
      payload: {
        jwt: jwtApp.jwt,
      },
    };

    this._jwtApp.set(jwtApp.iframeOrigin, jwtApp);

    this.sendMessageToFrame(message, jwtApp.iframeOrigin);
    if (jwtApp.iframeOrigin === window.location.origin) {
      this.sendMessageToSameWindow(message);
    }
  }

  set username(username: string) {
    this._username = username;

    const message: IMessage = {
      type: MessageType.USER_CHANGED,
      payload: {
        username,
      },
    };

    this.sendMessageToAllFrames(message);
    this.sendMessageToSameWindow(message);
  }

  set organizationId(organizationId: string) {
    this._organizationId = organizationId;

    const message: IMessage = {
      type: MessageType.ORGANIZATION_ID_CHANGED,
      payload: {
        organizationId,
      },
    };

    this.sendMessageToAllFrames(message);
    this.sendMessageToSameWindow(message);
  }

  set organizationResourceId(organizationResourceId: string) {
    this._organizationResourceId = organizationResourceId;

    const message: IMessage = {
      type: MessageType.ORGANIZATION_RESOURCE_ID_CHANGED,
      payload: {
        organizationResourceId,
      },
    };

    this.sendMessageToAllFrames(message);
    this.sendMessageToSameWindow(message);
  }

  set theme(theme: ITheme | undefined) {
    this._theme = theme;

    const message: IMessage = {
      type: MessageType.THEME_CHANGED,
      payload: {
        theme,
      },
    };

    this.sendMessageToAllFrames(message);
    this.sendMessageToSameWindow(message);
  }

  set brandName(brandName: string) {
    this._brandName = brandName;

    const message: IMessage = {
      type: MessageType.BRAND_NAME_CHANGED,
      payload: {
        brandName,
      },
    };
    this.sendMessageToAllFrames(message);
    this.sendMessageToSameWindow(message);
  }

  set defaultStandardTime(defaultStandardTime: any) {
    this._defaultStandardTime = defaultStandardTime;
  }

  get defaultStandardTime(): any {
    return this._defaultStandardTime;
  }

  get organizationId(): string {
    return this._organizationId;
  }

  get theme(): ITheme | undefined {
    return this._theme;
  }

  get brandName(): string {
    return this._brandName;
  }

  private sendMessageToAllFrames(message: IMessage) {
    // retrieve all iframes in the page
    const iframes = document.getElementsByTagName("iframe");

    // send a message to each iframe
    for (const iframe of iframes) {
      if (iframe.id && iframe.id.startsWith(APP_IFRAME_ID_PREFIX)) {
        iframe.contentWindow?.postMessage(message, {
          targetOrigin: iframe.src,
        });
      }
    }
  }

  private sendMessageToSameWindow(message: IMessage) {
    if (this._hasSameWindowClient) {
      window.postMessage(message, window.location.origin);
    }
  }

  private sendMessageToFrame(message: IMessage, iframeOrigin: string) {
    // retrieve all iframes in the page with source starting with iframeOrigin
    const iframes = document.querySelectorAll(`iframe[src^='${iframeOrigin}']`) as NodeListOf<HTMLIFrameElement>;

    for (const iframe of iframes) { 
      iframe.contentWindow?.postMessage(message, {
        targetOrigin: iframe.src,
      });
    }
  }

  /**
   * Whether a message comes from a client of this host: an app iframe of the page
   * (id starting with `corvina-app-connect-`, the same iframes the host posts to) in the
   * origin of its `src`, or a client in this same window and origin.
   *
   * Any other window that can post to this one — a page that opened it, a window it
   * opened, an iframe of a dashboard widget onto an arbitrary URL — would otherwise get
   * the context of the user and act on their behalf through the callbacks (navigation,
   * transactions, user preferences that call the platform APIs with the user's token).
   */
  private isFromClient(event: MessageEvent<IMessage>): boolean {
    if (!event.source) {
      return false;
    }
    if (event.source === window) {
      return event.origin === window.location.origin;
    }
    const appIframes = document.querySelectorAll<HTMLIFrameElement>(`iframe[id^="${APP_IFRAME_ID_PREFIX}"]`);
    const iframe = Array.from(appIframes).find((frame) => frame.contentWindow === event.source);
    return !!iframe && event.origin === originOf(iframe.src);
  }

  private async onMessage(event: MessageEvent<IMessage>) {
    if (!this.isFromClient(event)) {
      return;
    }
    console.debug("CorvinaHost: onMessage", event.data);

    switch (event.data?.type) {
      case MessageType.CORVINA_CONNECT_INIT:
        this.onCorvinaConnectInit(event);
        break;
      case MessageType.CORVINA_NAVIGATE:
        if (!this._onNavigateCallback) {
          console.warn("CorvinaHost: onNavigate callback is not defined");
          break;
        }

        this._onNavigateCallback?.(event.data.payload);
        break;
      case MessageType.IFRAME_HREF_CHANGED:
        if (event.data.payload.href && this._appHref !== event.data.payload.href) {
          this._appHref = event.data.payload.href;
          if (this._urlWatcher && this._appHref) {
            this._urlWatcher.setAppHref(this._appHref, event.data.payload.type);
          }
        }
        break;
      case MessageType.TRANSACTIONS_AUTHORIZATION_REQUEST:
        if (!this._onPreauthorizedTransactionAuthorizationRequestCallback) {
          console.warn("CorvinaHost: onPaymentAuthorizationRequest callback is not defined");
          break;
        }

        this._onPreauthorizedTransactionAuthorizationRequestCallback?.(event);
        break;
      case MessageType.USER_PREFERENCE_SET_REQUEST:
        try {
          await this._onUserPreferenceSetRequestCallback?.(event);
        } catch (error) {
          console.error("CorvinaHost: Error in onUserPreferenceSetRequest callback", error);
        } finally {
          const response: IMessage = {
            type: MessageType.USER_PREFERENCE_SET_RESPONSE,
            payload: {
              key: event.data.payload.key,
            }
          };

          if (event.source) {
            event.source.postMessage(response, { targetOrigin: event.origin });
          } else {
            console.warn("CorvinaHost: Event source is not defined", event);
          }
        }

        break;
      case MessageType.USER_PREFERENCE_GET_REQUEST:
        let userPrefPayload: {key: string, value: string} | undefined = undefined;
        try {
          userPrefPayload = await this._onUserPreferenceGetRequestCallback?.(event);
        } catch (error) {
          console.error("CorvinaHost: Error in onUserPreferenceGetRequest callback", error);
        } finally {
          const response: IMessage = {
            type: MessageType.USER_PREFERENCE_GET_RESPONSE,
            payload: userPrefPayload
          };

          if (event.source) {
            event.source.postMessage(response, { targetOrigin: event.origin });
          } else {
            console.warn("CorvinaHost: Event source is not defined", event);
          }
        }
        break;
      case MessageType.WEBMCP_TOOLS_SET:
        this.onAppToolsSet(event);
        break;
      case MessageType.WEBMCP_TOOL_RESULT:
        this.onAppToolResult(event);
        break;
      case MessageType.ASSISTANT_PLAN_RESULT:
        this.receivePlanResult(event);
        break;
      case MessageType.ASSISTANT_PLAN_HISTORY:
        this.receivePlanHistory(event);
        break;
      default:
        break;
    }
  }

  /**
   * Calls `listener` with the tools of every app that published some, now and each time an app
   * publishes again. Returns what stops the calls.
   */
  onAppTools(listener: AppToolsListener): IDisposable {
    this._appToolsListeners.add(listener);
    for (const [origin, { state }] of this._appTools) {
      listener(origin, state);
    }
    return { dispose: () => this._appToolsListeners.delete(listener) };
  }

  /** The tools the app at `origin` published, if any. */
  appTools(origin: string): AppToolsState | undefined {
    return this._appTools.get(origin)?.state;
  }

  /**
   * Forgets the tools of the app at `origin`, e.g. when its iframe is removed: an app that is gone
   * cannot withdraw them itself. Its calls still running fail, and the listeners get an empty list.
   */
  forgetAppTools(origin: string) {
    if (!this._appTools.delete(origin)) {
      return;
    }
    // reject removes the call from the map itself
    for (const call of Array.from(this._pendingToolCalls.values())) {
      if (call.origin === origin) {
        call.reject(new Error(`CorvinaHost: the app at ${origin} is gone`));
      }
    }
    for (const [key, request] of Array.from(this._pendingPlanRequests)) {
      if (request.origin === origin) {
        request.reject(new Error(`CorvinaHost: the app at ${origin} is gone`));
        this._pendingPlanRequests.delete(key);
      }
    }
    this.notifyAppTools(origin, { tools: [], context: {} });
  }

  /**
   * Tells the app at `origin` that the user accepted or blocked its plan `planId`, and resolves with the app's answer
   * (see appPlans.ts). Call it only after a click of the user.
   */
  decideAppPlan(origin: string, planId: string, decision: AppPlanDecision, options?: AppPlanRequestOptions): Promise<AppPlanResult> {
    const payload: AppPlanDecisionPayload = { protocol: APP_TOOLS_PROTOCOL, planId, decision };
    return this.requestAppPlan(origin, planId, MessageType.ASSISTANT_PLAN_DECISION, payload, options);
  }

  /** Asks the app at `origin` to undo its plan `planId`; resolves with `undone`, or `failed` with the reason. */
  undoAppPlan(origin: string, planId: string, options?: AppPlanRequestOptions): Promise<AppPlanResult> {
    const payload: AppPlanCommandPayload = { protocol: APP_TOOLS_PROTOCOL, planId };
    return this.requestAppPlan(origin, planId, MessageType.ASSISTANT_PLAN_UNDO, payload, options);
  }

  /** Asks the app at `origin` to apply again its plan `planId`; resolves with `applied`, or `failed` with the reason. */
  redoAppPlan(origin: string, planId: string, options?: AppPlanRequestOptions): Promise<AppPlanResult> {
    const payload: AppPlanCommandPayload = { protocol: APP_TOOLS_PROTOCOL, planId };
    return this.requestAppPlan(origin, planId, MessageType.ASSISTANT_PLAN_REDO, payload, options);
  }

  /** Shows in the app at `origin` what a plan item changes, or stops with null. */
  highlightInApp(origin: string, target: string | null) {
    const app = this._appTools.get(origin);
    if (!app) {
      return;
    }
    const payload: AppHighlightPayload = { protocol: APP_TOOLS_PROTOCOL, target };
    app.source.postMessage({ type: MessageType.ASSISTANT_HIGHLIGHT, payload } as IMessage, { targetOrigin: origin });
  }

  /** Calls `listener` with every plan result of the apps, also the ones nobody asked for (`expired`). */
  onAppPlanResult(listener: AppPlanResultListener): IDisposable {
    this._planResultListeners.add(listener);
    return { dispose: () => this._planResultListeners.delete(listener) };
  }

  /** Calls `listener` each time an app says what can be undone or redone. */
  onAppPlanHistory(listener: AppPlanHistoryListener): IDisposable {
    this._planHistoryListeners.add(listener);
    return { dispose: () => this._planHistoryListeners.delete(listener) };
  }

  private requestAppPlan(origin: string, planId: string, type: MessageType, payload: unknown, { timeoutMs = DEFAULT_PLAN_TIMEOUT_MS }: AppPlanRequestOptions = {}): Promise<AppPlanResult> {
    // the plans come from the result of a tool, so the app has published tools and its window is known
    const app = this._appTools.get(origin);
    if (!app) {
      return Promise.reject(new Error(`CorvinaHost: the app at ${origin} is not connected`));
    }
    const key = `${origin} ${planId}`;
    // the answers carry no request id, so a second request could get the answer of the first; and the app would run both
    if (this._pendingPlanRequests.has(key)) {
      return Promise.reject(new Error(`CorvinaHost: a request on the plan ${planId} is still waiting for the app's answer`));
    }
    return new Promise<AppPlanResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pendingPlanRequests.get(key) === request) {
          this._pendingPlanRequests.delete(key);
          reject(new Error(`CorvinaHost: the app at ${origin} did not answer about the plan ${planId} in ${timeoutMs} ms`));
        }
      }, timeoutMs);
      const request: PendingPlanRequest = {
        origin,
        source: app.source,
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      this._pendingPlanRequests.set(key, request);
      try {
        app.source.postMessage({ type, payload } as IMessage, { targetOrigin: origin });
      } catch (error) {
        this._pendingPlanRequests.delete(key);
        request.reject(new Error(`CorvinaHost: the request on the plan ${planId} cannot be sent: ${errorText(error)}`));
      }
    });
  }

  /** Runs the tool `name` of the app at `origin` and resolves with its output; rejects with the app's error. */
  callAppTool(origin: string, name: string, input: unknown, { signal, timeoutMs = DEFAULT_TOOL_CALL_TIMEOUT_MS }: AppToolCallOptions = {}): Promise<unknown> {
    const app = this._appTools.get(origin);
    if (!app || !app.state.tools.some((tool) => tool.name === name)) {
      return Promise.reject(new Error(`CorvinaHost: the app at ${origin} has no tool ${name}`));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("CorvinaHost: the call was cancelled"));
    }

    const callId = newCallId();
    return new Promise<unknown>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        const cancel: AppToolCancelPayload = { protocol: APP_TOOLS_PROTOCOL, callId };
        app.source.postMessage({ type: MessageType.WEBMCP_TOOL_CANCEL, payload: cancel } as IMessage, { targetOrigin: origin });
        finish(() => reject(new Error("CorvinaHost: the call was cancelled")));
      };
      const finish = (settle: () => void) => {
        if (!this._pendingToolCalls.delete(callId)) {
          return;
        }
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        settle();
      };

      this._pendingToolCalls.set(callId, {
        origin,
        source: app.source,
        resolve: (output) => finish(() => resolve(output)),
        reject: (error) => finish(() => reject(error)),
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs) {
        timeout = setTimeout(() => {
          const cancel: AppToolCancelPayload = { protocol: APP_TOOLS_PROTOCOL, callId };
          app.source.postMessage({ type: MessageType.WEBMCP_TOOL_CANCEL, payload: cancel } as IMessage, { targetOrigin: origin });
          finish(() => reject(new Error(`CorvinaHost: ${name} did not answer in ${timeoutMs} ms`)));
        }, timeoutMs);
      }

      const call: AppToolCallPayload = { protocol: APP_TOOLS_PROTOCOL, callId, name, input };
      try {
        app.source.postMessage({ type: MessageType.WEBMCP_TOOL_CALL, payload: call } as IMessage, { targetOrigin: origin });
      } catch (error) {
        // e.g. an input that cannot be copied to the app: nothing was sent, so nothing waits
        finish(() => reject(new Error(`CorvinaHost: the call to ${name} cannot be sent: ${errorText(error)}`)));
      }
    });
  }

  private onAppToolsSet(event: MessageEvent<IMessage>) {
    const payload = event.data.payload as AppToolsSetPayload | undefined;
    if (payload?.protocol !== APP_TOOLS_PROTOCOL || !Array.isArray(payload.tools) || !event.source) {
      return;
    }

    // an invalid tool or a second one with the same name is left out, the others are kept
    const tools: AppToolDefinition[] = [];
    for (const tool of payload.tools) {
      const reason = invalidToolReason(tool) ?? (tools.some((t) => t.name === tool.name) ? `tool ${tool.name} is published twice` : undefined);
      if (reason) {
        console.warn(`CorvinaHost: ${event.origin}: ${reason}`);
        continue;
      }
      tools.push(toolDefinition(tool));
    }

    // Two windows of the same origin share one entry: the last that published tools is used. An empty list from
    // another window does not withdraw the tools of the window in use, e.g. a second iframe of the app that has none.
    const current = this._appTools.get(event.origin);
    if (current && current.source !== event.source && !tools.length) {
      return;
    }
    const state: AppToolsState = { tools, context: cleanContext(payload.context) };
    this._appTools.set(event.origin, { state, source: event.source });
    this.notifyAppTools(event.origin, state);
  }

  private onAppToolResult(event: MessageEvent<IMessage>) {
    const payload = event.data.payload as AppToolResultPayload | undefined;
    if (payload?.protocol !== APP_TOOLS_PROTOCOL) {
      return;
    }
    const call = this._pendingToolCalls.get(payload.callId);
    // only the window the call went to can answer it
    if (!call || call.origin !== event.origin || call.source !== event.source) {
      return;
    }
    if (payload.ok) {
      call.resolve(payload.output);
    } else {
      call.reject(new Error(payload.error || "the tool failed"));
    }
  }

  private receivePlanResult(event: MessageEvent<IMessage>) {
    const payload = event.data.payload as AppPlanResultPayload | undefined;
    const result = payload?.protocol === APP_TOOLS_PROTOCOL ? cleanPlanResult(payload) : undefined;
    if (!result) {
      return;
    }
    // only the window that published the tools proposes plans and answers about them
    if (!this.fromAppInUse(event)) {
      return;
    }
    const key = `${event.origin} ${result.planId}`;
    const request = this._pendingPlanRequests.get(key);
    if (request && request.source === event.source) {
      this._pendingPlanRequests.delete(key);
      request.resolve(result);
    }
    for (const listener of this._planResultListeners) {
      try {
        listener(event.origin, result);
      } catch (error) {
        console.error(`CorvinaHost: a plan result listener failed: ${errorText(error)}`);
      }
    }
  }

  private receivePlanHistory(event: MessageEvent<IMessage>) {
    const payload = event.data.payload as AppPlanHistoryPayload | undefined;
    const history = payload?.protocol === APP_TOOLS_PROTOCOL ? cleanPlanHistory(payload) : undefined;
    if (!history || !this.fromAppInUse(event)) {
      return;
    }
    for (const listener of this._planHistoryListeners) {
      try {
        listener(event.origin, history);
      } catch (error) {
        console.error(`CorvinaHost: a plan history listener failed: ${errorText(error)}`);
      }
    }
  }

  /** True when the message comes from the window whose tools are in use for its origin. */
  private fromAppInUse(event: MessageEvent<IMessage>): boolean {
    const app = this._appTools.get(event.origin);
    return !!app && !!event.source && app.source === event.source;
  }

  private notifyAppTools(origin: string, state: AppToolsState) {
    for (const listener of this._appToolsListeners) {
      try {
        listener(origin, state);
      } catch (error) {
        console.error(`CorvinaHost: an app tools listener failed: ${errorText(error)}`);
      }
    }
  }

  private onCorvinaConnectInit(event: MessageEvent<IMessage>) {
    const response: IMessage = {
      type: MessageType.CORVINA_CONNECT_INIT_RESPONSE,
      payload: {
        jwt: this._jwtApp.get(event.origin)?.jwt,
        username: this._username,
        organizationId: this._organizationId,
        organizationResourceId: this._organizationResourceId,
        corvinaHost: this._corvinaHost,
        corvinaDomain: this._corvinaDomain,
        theme: this._theme,
        defaultStandardTime: this._defaultStandardTime,
        brandName: this._brandName,	
      },
    };

    // only once a client in this window can complete the handshake with this response (e.g. not without a jwt)
    if (event.source === window && !missingInitField(response.payload)) {
      this._hasSameWindowClient = true;
    }

    if (event.source) {
      event.source.postMessage(response, { targetOrigin: event.origin });
    } else {
      console.warn("CorvinaHost: Event source is not defined", event);
    }
  }

  static async create({
    jwtApp,
    username,
    organizationId,
    organizationResourceId,
    corvinaHost,
    corvinaDomain,
    theme,
    defaultStandardTime,
    brandName,
  }: {
    jwtApp: IJwtAppMap;
    username: string;
    organizationId: string;
    organizationResourceId: string;
    corvinaHost: string;
    corvinaDomain: string;
    theme?: ITheme;
    defaultStandardTime: any;
    brandName: string;
  }): Promise<CorvinaHost> {
    return new CorvinaHost({ jwtApp, username, organizationId, organizationResourceId, corvinaHost, corvinaDomain, theme, defaultStandardTime, brandName });
  }

  enableNavigationSync() {
    // initialize appHref
    this._appHref = UrlWatcher.extractAppHref();

    this._urlWatcher = new UrlWatcher(({type}) => {
      const newAppHref = UrlWatcher.extractAppHref();
      if (newAppHref !== this._appHref) {
        const message: IMessage = {
          type: MessageType.IFRAME_HREF_CHANGED,
          payload: {
            href: newAppHref,
            type 
          },
        }
        this.sendMessageToAllFrames(message);  
        this._appHref = newAppHref;
      }
    });  
  }

  disableNavigationSync() {
    this._urlWatcher?.dispose();
    this._urlWatcher = undefined;
  }
}
