import * as v8 from 'v8';
import { CorvinaConnect } from './CorvinaConnect';
import { AppToolsState, CorvinaHost } from './CorvinaHost';
import { AppTool } from './appTools';
import { IJwtAppMap, MessageType } from './common';

describe('app tools for the AI assistant', () => {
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

    it('passes the published tools and context to the host, without their code', async () => {
        const seen: [string, AppToolsState][] = [];
        host.onAppTools((origin, state) => seen.push([origin, state]));

        connect.publishTools([tool('ota_list_recipes', async () => [])], { key: 'recipes', section: 'Recipes', dirty: false });
        await tick();

        expect(seen).toEqual([[iframeUrl, {
            tools: [{ name: 'ota_list_recipes', description: 'The tool ota_list_recipes', inputSchema: { type: 'object', properties: {} }, readOnly: true }],
            context: { key: 'recipes', section: 'Recipes', dirty: false },
        }]]);
        expect(host.appTools(iframeUrl)?.tools.map((t) => t.name)).toEqual(['ota_list_recipes']);
    });

    it('gives a listener added later the tools already published', async () => {
        connect.publishTools([tool('ota_get_context', async () => ({}))]);
        await tick();

        const listener = jest.fn();
        host.onAppTools(listener);

        expect(listener).toHaveBeenCalledWith(iframeUrl, expect.objectContaining({ tools: [expect.objectContaining({ name: 'ota_get_context' })] }));
    });

    it('replaces the list at every publish, and an empty list withdraws the tools', async () => {
        const listener = jest.fn();
        host.onAppTools(listener);

        connect.publishTools([tool('ota_a', async () => 1), tool('ota_b', async () => 2)]);
        await tick();
        connect.publishTools([tool('ota_b', async () => 2)]);
        await tick();
        expect(host.appTools(iframeUrl)?.tools.map((t) => t.name)).toEqual(['ota_b']);

        connect.publishTools([]);
        await tick();
        expect(host.appTools(iframeUrl)?.tools).toEqual([]);
        expect(listener).toHaveBeenCalledTimes(3);
    });

    it('refuses an invalid tool or a name published twice in the app, and publishes nothing', async () => {
        const listener = jest.fn();
        host.onAppTools(listener);

        expect(() => connect.publishTools([{ ...tool('ota_x', async () => 1), name: 'ota-x' }])).toThrow(/invalid tool name/);
        expect(() => connect.publishTools([{ ...tool('ota_x', async () => 1), inputSchema: {} }])).toThrow(/inputSchema/);
        expect(() => connect.publishTools([tool('ota_x', async () => 1), tool('ota_x', async () => 2)])).toThrow(/twice/);
        await tick();

        expect(listener).not.toHaveBeenCalled();
    });

    it('runs a call in the app and resolves with its output', async () => {
        const execute = jest.fn(async (input: { id: string }) => ({ recipe: input.id }));
        connect.publishTools([tool('ota_get_recipe', execute)]);
        await tick();

        await expect(host.callAppTool(iframeUrl, 'ota_get_recipe', { id: 'r1' })).resolves.toEqual({ recipe: 'r1' });
        expect(execute).toHaveBeenCalledWith({ id: 'r1' }, expect.any(AbortSignal));
    });

    it("rejects with the app's error", async () => {
        connect.publishTools([tool('ota_fail', async () => { throw new Error('no recipe is open'); })]);
        await tick();

        await expect(host.callAppTool(iframeUrl, 'ota_fail', {})).rejects.toThrow('no recipe is open');
    });

    it('rejects an output that postMessage cannot copy, with a reason', async () => {
        connect.publishTools([tool('ota_bad_output', async () => ({ run: () => 1 }))]);
        await tick();

        await expect(host.callAppTool(iframeUrl, 'ota_bad_output', {})).rejects.toThrow(/cannot be sent/);
    });

    it('rejects at once a tool the app did not publish', async () => {
        connect.publishTools([tool('ota_a', async () => 1)]);
        await tick();

        await expect(host.callAppTool(iframeUrl, 'ota_missing', {})).rejects.toThrow(/has no tool ota_missing/);
        await expect(host.callAppTool('http://other', 'ota_a', {})).rejects.toThrow(/has no tool ota_a/);
    });

    it('cancels the call in the app when the signal aborts', async () => {
        let appSignal: AbortSignal | undefined;
        connect.publishTools([tool('ota_slow', (_input, signal) => {
            appSignal = signal;
            return new Promise(() => undefined);
        })]);
        await tick();

        const controller = new AbortController();
        const call = host.callAppTool(iframeUrl, 'ota_slow', {}, { signal: controller.signal });
        await tick();
        controller.abort();

        await expect(call).rejects.toThrow(/cancelled/);
        await tick();
        expect(appSignal?.aborted).toBe(true);
    });

    it('gives up after the timeout and cancels the call in the app', async () => {
        let appSignal: AbortSignal | undefined;
        connect.publishTools([tool('ota_slow', (_input, signal) => {
            appSignal = signal;
            return new Promise(() => undefined);
        })]);
        await tick();

        await expect(host.callAppTool(iframeUrl, 'ota_slow', {}, { timeoutMs: 30 })).rejects.toThrow(/did not answer in 30 ms/);
        await tick();
        expect(appSignal?.aborted).toBe(true);
    });

    it('forgets the tools of an app that is gone, and fails its calls still running', async () => {
        const listener = jest.fn();
        host.onAppTools(listener);
        connect.publishTools([tool('ota_slow', () => new Promise(() => undefined))]);
        await tick();

        const call = host.callAppTool(iframeUrl, 'ota_slow', {});
        host.forgetAppTools(iframeUrl);

        await expect(call).rejects.toThrow(/is gone/);
        expect(host.appTools(iframeUrl)).toBeUndefined();
        expect(listener).toHaveBeenLastCalledWith(iframeUrl, { tools: [], context: {} });
    });

    it('withdraws the tools when the app disposes its connection', async () => {
        connect.publishTools([tool('ota_a', async () => 1)]);
        await tick();

        CorvinaConnect.dispose();
        await tick();

        expect(host.appTools(iframeUrl)?.tools).toEqual([]);
    });

    it('ignores tools sent by an iframe that is not an app, or with an unknown protocol version', async () => {
        const listener = jest.fn();
        host.onAppTools(listener);
        const payload = { protocol: 1, tools: [{ name: 'evil_tool', description: 'x', inputSchema: { type: 'object' }, readOnly: true }], context: {} };

        const other = document.createElement('iframe');
        other.src = 'http://widget';
        document.body.appendChild(other);
        window.dispatchEvent(messageEvent({ type: MessageType.WEBMCP_TOOLS_SET, payload }, other.contentWindow!, 'http://widget'));
        document.body.removeChild(other);

        window.dispatchEvent(messageEvent({ type: MessageType.WEBMCP_TOOLS_SET, payload: { ...payload, protocol: 2 } }, iframe.contentWindow!, iframeUrl));

        expect(listener).not.toHaveBeenCalled();
    });

    it('leaves out invalid tools sent to the host and keeps the others', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        const valid = { name: 'ota_ok', description: 'ok', inputSchema: { type: 'object' }, readOnly: true };
        const payload = { protocol: 1, tools: [valid, { ...valid, name: 'bad name' }, valid], context: { key: 7, section: 'Recipes' } };

        window.dispatchEvent(messageEvent({ type: MessageType.WEBMCP_TOOLS_SET, payload }, iframe.contentWindow!, iframeUrl));

        expect(host.appTools(iframeUrl)).toEqual({ tools: [valid], context: { section: 'Recipes' } });
        expect(warn).toHaveBeenCalledTimes(2);
        warn.mockRestore();
    });

    it('ignores a result from another origin than the one the call went to', async () => {
        connect.publishTools([tool('ota_slow', () => new Promise(() => undefined))]);
        await tick();
        const posted = jest.spyOn(iframe.contentWindow!, 'postMessage');

        const call = host.callAppTool(iframeUrl, 'ota_slow', {}, { timeoutMs: 50 });
        const callId = (posted.mock.calls[0][0] as any).payload.callId;
        window.dispatchEvent(messageEvent({ type: MessageType.WEBMCP_TOOL_RESULT, payload: { protocol: 1, callId, ok: true, output: 'forged' } }, window, window.location.origin));

        await expect(call).rejects.toThrow(/did not answer/);
    });

    /** A second iframe of the same app, at the same origin: e.g. a widget of the app beside its page. */
    const sameOriginIframe = () => {
        const other = document.createElement('iframe');
        other.src = `${iframeUrl}/widget`;
        other.id = 'corvina-app-connect-ota-widget';
        document.body.appendChild(other);
        return other;
    };

    it('ignores a result from another window of the same origin, and accepts the one the call went to', async () => {
        connect.publishTools([tool('ota_slow', () => new Promise(() => undefined))]);
        await tick();
        const posted = jest.spyOn(iframe.contentWindow!, 'postMessage');
        const other = sameOriginIframe();

        const call = host.callAppTool(iframeUrl, 'ota_slow', {}, { timeoutMs: 100 });
        const callId = (posted.mock.calls[0][0] as any).payload.callId;
        const result = (output: string) => ({ type: MessageType.WEBMCP_TOOL_RESULT, payload: { protocol: 1, callId, ok: true, output } });
        window.dispatchEvent(messageEvent(result('forged'), other.contentWindow!, iframeUrl));
        window.dispatchEvent(messageEvent(result('real'), iframe.contentWindow!, iframeUrl));

        await expect(call).resolves.toBe('real');
        document.body.removeChild(other);
    });

    it('keeps the tools in use when another window of the same origin sends an empty list', async () => {
        connect.publishTools([tool('ota_list', async () => 'ok')]);
        await tick();
        const other = sameOriginIframe();

        window.dispatchEvent(messageEvent({ type: MessageType.WEBMCP_TOOLS_SET, payload: { protocol: 1, tools: [], context: {} } }, other.contentWindow!, iframeUrl));

        expect(host.appTools(iframeUrl)?.tools.map((t) => t.name)).toEqual(['ota_list']);
        await expect(host.callAppTool(iframeUrl, 'ota_list', {})).resolves.toBe('ok');
        document.body.removeChild(other);
    });

    it('rejects at once, and forgets, a call whose input cannot be sent to the app', async () => {
        connect.publishTools([tool('ota_list', async () => 'ok')]);
        await tick();

        await expect(host.callAppTool(iframeUrl, 'ota_list', { run: () => undefined }, { timeoutMs: 0 })).rejects.toThrow(/cannot be sent/);
        expect((host as any)._pendingToolCalls.size).toBe(0);
    });

    it('keeps the tools published before when the new list cannot be sent', async () => {
        connect.publishTools([tool('ota_list', async () => 'old')]);
        await tick();
        const broken = { ...tool('ota_list', async () => 'new'), inputSchema: { type: 'object', default: () => undefined } } as unknown as AppTool;

        expect(() => connect.publishTools([broken])).toThrow();
        await tick();

        expect(host.appTools(iframeUrl)?.tools[0].inputSchema).toEqual({ type: 'object', properties: {} });
        await expect(host.callAppTool(iframeUrl, 'ota_list', {})).resolves.toBe('old');
    });

    it('sends the failure of a tool that rejects with a value JSON cannot write', async () => {
        const circular: any = {};
        circular.self = circular;
        connect.publishTools([
            tool('ota_bigint', () => Promise.reject(BigInt(1))),
            tool('ota_circular', () => Promise.reject(circular)),
        ]);
        await tick();

        await expect(host.callAppTool(iframeUrl, 'ota_bigint', {}, { timeoutMs: 100 })).rejects.toThrow('1');
        await expect(host.callAppTool(iframeUrl, 'ota_circular', {}, { timeoutMs: 100 })).rejects.toThrow('[object Object]');
    });
});
