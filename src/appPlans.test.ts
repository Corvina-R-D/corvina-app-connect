import * as v8 from 'v8';
import { CorvinaConnect } from './CorvinaConnect';
import { CorvinaHost } from './CorvinaHost';
import { AppTool } from './appTools';
import { AppPlanHandlers, cleanPlanView, planProposal, readPlanProposal } from './appPlans';
import { IJwtAppMap, MessageType } from './common';

describe('plans of the apps for the AI assistant', () => {
    const iframeUrl = 'http://iframe';
    const jwtApp = new Map() as IJwtAppMap;
    jwtApp.set(iframeUrl, { jwt: 'test-jwt', iframeOrigin: iframeUrl });

    let host: CorvinaHost;
    let iframe: HTMLIFrameElement;
    let connect: CorvinaConnect;

    /** jsdom's postMessage sets neither `source` nor `origin`: set them as a browser does. */
    const messageEvent = (data: any, source: Window, origin: string): MessageEvent => {
        const event = new MessageEvent('message', { data, origin });
        Object.defineProperty(event, 'source', { value: source });
        return event;
    };

    /** The two windows of an app iframe and its host: each one's postMessage reaches the other, from the right origin. */
    const connectWindows = (iframeWindow: Window) => {
        const mainWindowFromIFrame = new Proxy(window, {
            get(target: any, prop: any, receiver: any) {
                if (prop === 'postMessage') {
                    return (message: any) => {
                        // copied now, so a message that cannot be copied throws to the caller
                        const copy = structuredCopy(message);
                        setTimeout(() => target.dispatchEvent(messageEvent(copy, iframeWindow, iframeUrl)));
                    };
                }
                return Reflect.get(target, prop, receiver);
            },
        });
        (iframeWindow as any).postMessage = (message: any) => {
            const copy = structuredCopy(message);
            setTimeout(() => iframeWindow.dispatchEvent(messageEvent(copy, mainWindowFromIFrame, window.location.origin)));
        };
        return mainWindowFromIFrame as Window;
    };

    /**
     * postMessage copies the message, and a function in it fails, as in a browser. jsdom has no
     * structuredClone: Node's serializer copies the same way.
     */
    const structuredCopy = (message: any) => v8.deserialize(v8.serialize(message));

    const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

    const tool = (name: string, execute: AppTool['execute'], readOnly = true): AppTool => ({
        name,
        description: `The tool ${name}`,
        inputSchema: { type: 'object', properties: {} },
        readOnly,
        execute,
    });

    beforeEach(async () => {
        host = await CorvinaHost.create({
            jwtApp,
            username: 'user',
            organizationId: 'org',
            organizationResourceId: 'org-resource',
            corvinaHost: 'http://localhost',
            corvinaDomain: 'localhost',
            defaultStandardTime: new Date(),
            brandName: 'Brand',
        });
        iframe = document.createElement('iframe');
        iframe.src = iframeUrl;
        iframe.id = 'corvina-app-connect-ota';
        document.body.appendChild(iframe);
        const hostWindow = connectWindows(iframe.contentWindow!);
        connect = await CorvinaConnect.create({ corvinaHost: 'http://localhost', currentWindow: iframe.contentWindow!, corvinaHostWindow: hostWindow });
    });

    afterEach(() => {
        CorvinaConnect.dispose();
        host.dispose();
        document.body.removeChild(iframe);
    });

    const VIEW = { groups: [{ kind: 'add' as const, items: [{ title: 'Module HMI Runtime 2.4.1', target: 'module:HMI Runtime' }] }] };

    /** An app that proposes plans with its tool and applies them when the user decides. */
    const proposeTool = () =>
        tool('ota_propose_recipe_plan', async () => planProposal({ planId: 'p1', summary: 'Add the HMI runtime', view: VIEW }), false);

    const handlers = (overrides: Partial<AppPlanHandlers> = {}): AppPlanHandlers => ({
        decide: jest.fn(async (planId, decision) => ({ planId, status: decision === 'accept' ? 'applied' as const : 'blocked' as const })),
        undo: jest.fn(async (planId) => ({ planId, status: 'undone' as const })),
        redo: jest.fn(async (planId) => ({ planId, status: 'applied' as const })),
        highlight: jest.fn(),
        ...overrides,
    });

    it('a tool proposes a plan in its result, and the host reads it', async () => {
        connect.publishTools([proposeTool()]);
        await tick();

        const output = await host.callAppTool(iframeUrl, 'ota_propose_recipe_plan', {});
        expect(readPlanProposal(output)).toEqual({
            protocol: 1,
            planId: 'p1',
            summary: 'Add the HMI runtime',
            view: { groups: VIEW.groups, notes: [], warnings: [] },
        });
        expect(readPlanProposal({ total: 3 })).toBeUndefined();
    });

    it('sends the decision, the undo and the redo to the app, and resolves with its answers', async () => {
        const app = handlers();
        connect.handlePlans(app);
        connect.publishTools([proposeTool()]);
        await tick();

        await expect(host.decideAppPlan(iframeUrl, 'p1', 'accept')).resolves.toEqual({ planId: 'p1', status: 'applied' });
        await expect(host.undoAppPlan(iframeUrl, 'p1')).resolves.toEqual({ planId: 'p1', status: 'undone' });
        await expect(host.redoAppPlan(iframeUrl, 'p1')).resolves.toEqual({ planId: 'p1', status: 'applied' });
        await expect(host.decideAppPlan(iframeUrl, 'p2', 'block')).resolves.toEqual({ planId: 'p2', status: 'blocked' });
        expect(app.decide).toHaveBeenCalledWith('p1', 'accept');
        expect(app.undo).toHaveBeenCalledWith('p1');
        expect(app.redo).toHaveBeenCalledWith('p1');
    });

    it('answers failed, with the reason, when the app has no handlers, throws or gives a result that is not valid', async () => {
        connect.publishTools([proposeTool()]);
        await tick();
        await expect(host.decideAppPlan(iframeUrl, 'p1', 'accept')).resolves.toEqual({ planId: 'p1', status: 'failed', reason: 'the app does not handle plans now' });

        connect.handlePlans(handlers({ undo: async () => { throw new Error('The draft changed'); } }));
        await expect(host.undoAppPlan(iframeUrl, 'p1')).resolves.toEqual({ planId: 'p1', status: 'failed', reason: 'The draft changed' });

        connect.handlePlans(handlers({ redo: async () => ({ planId: 'other', status: 'applied' as const }) }));
        await expect(host.redoAppPlan(iframeUrl, 'p1')).resolves.toMatchObject({ planId: 'p1', status: 'failed' });
    });

    it('tells the listeners about a plan the app dropped, and about what can be undone', async () => {
        connect.publishTools([proposeTool()]);
        await tick();
        const results = jest.fn();
        const histories = jest.fn();
        host.onAppPlanResult(results);
        host.onAppPlanHistory(histories);

        connect.sendPlanResult({ planId: 'p1', status: 'expired', reason: 'The user changed the draft' });
        connect.publishPlanHistory({ canUndo: false, canRedo: false, reason: 'The user changed the draft' });
        await tick();

        expect(results).toHaveBeenCalledWith(iframeUrl, { planId: 'p1', status: 'expired', reason: 'The user changed the draft' });
        expect(histories).toHaveBeenCalledWith(iframeUrl, { canUndo: false, canRedo: false, reason: 'The user changed the draft' });
        expect(() => connect.sendPlanResult({ planId: 'p1', status: 'done' as any })).toThrow(/invalid plan result/);
    });

    it('sends the highlight to the app', async () => {
        const app = handlers();
        connect.handlePlans(app);
        connect.publishTools([proposeTool()]);
        await tick();

        host.highlightInApp(iframeUrl, 'module:HMI Runtime');
        host.highlightInApp(iframeUrl, null);
        await tick();

        expect(app.highlight).toHaveBeenNthCalledWith(1, 'module:HMI Runtime');
        expect(app.highlight).toHaveBeenNthCalledWith(2, null);
    });

    it('gives up when the app does not answer, and fails the requests of an app that is gone', async () => {
        connect.handlePlans(handlers({ decide: () => new Promise(() => undefined) }));
        connect.publishTools([proposeTool()]);
        await tick();

        await expect(host.decideAppPlan(iframeUrl, 'p1', 'accept', { timeoutMs: 30 })).rejects.toThrow(/did not answer/);
        const request = host.decideAppPlan(iframeUrl, 'p1', 'accept');
        host.forgetAppTools(iframeUrl);
        await expect(request).rejects.toThrow(/is gone/);
        await expect(host.undoAppPlan(iframeUrl, 'p1')).rejects.toThrow(/not connected/);
    });

    it('ignores a plan result sent by another origin', async () => {
        connect.handlePlans(handlers({ decide: () => new Promise(() => undefined) }));
        connect.publishTools([proposeTool()]);
        await tick();

        const request = host.decideAppPlan(iframeUrl, 'p1', 'accept', { timeoutMs: 50 });
        window.dispatchEvent(messageEvent({ type: MessageType.ASSISTANT_PLAN_RESULT, payload: { protocol: 1, planId: 'p1', status: 'applied' } }, window, window.location.origin));

        await expect(request).rejects.toThrow(/did not answer/);
    });

    it('keeps only the known fields of a plan view', () => {
        expect(cleanPlanView({ groups: [{ kind: 'weird', items: [{ title: 'x', before: 1, after: '2', extra: true }] }], notes: ['n', 3] })).toEqual({
            groups: [{ kind: 'other', items: [{ title: 'x', after: '2' }] }],
            notes: ['n'],
            warnings: [],
        });
    });

    it('refuses a second request on a plan while the first waits, so that the app does not run both', async () => {
        let finish: (value: any) => void = () => undefined;
        const app = handlers({ decide: jest.fn(() => new Promise((resolve) => (finish = resolve))) });
        connect.handlePlans(app);
        connect.publishTools([proposeTool()]);
        await tick();

        const first = host.decideAppPlan(iframeUrl, 'p1', 'accept');
        await expect(host.decideAppPlan(iframeUrl, 'p1', 'accept')).rejects.toThrow(/still waiting/);
        await tick();
        finish({ planId: 'p1', status: 'applied' });

        await expect(first).resolves.toEqual({ planId: 'p1', status: 'applied' });
        expect(app.decide).toHaveBeenCalledTimes(1);
        await expect(host.undoAppPlan(iframeUrl, 'p1')).resolves.toEqual({ planId: 'p1', status: 'undone' });
    });

    it('ignores a plan result and a history sent by another window of the same origin', async () => {
        connect.handlePlans(handlers({ decide: () => new Promise(() => undefined) }));
        connect.publishTools([proposeTool()]);
        await tick();
        const other = document.createElement('iframe');
        other.src = `${iframeUrl}/widget`;
        other.id = 'corvina-app-connect-ota-widget';
        document.body.appendChild(other);
        const results = jest.fn();
        const history = jest.fn();
        host.onAppPlanResult(results);
        host.onAppPlanHistory(history);

        const request = host.decideAppPlan(iframeUrl, 'p1', 'accept', { timeoutMs: 50 });
        window.dispatchEvent(messageEvent({ type: MessageType.ASSISTANT_PLAN_RESULT, payload: { protocol: 1, planId: 'p1', status: 'applied' } }, other.contentWindow!, iframeUrl));
        window.dispatchEvent(messageEvent({ type: MessageType.ASSISTANT_PLAN_HISTORY, payload: { protocol: 1, canUndo: true, canRedo: false } }, other.contentWindow!, iframeUrl));

        await expect(request).rejects.toThrow(/did not answer/);
        expect(results).not.toHaveBeenCalled();
        expect(history).not.toHaveBeenCalled();
        document.body.removeChild(other);
    });
});
