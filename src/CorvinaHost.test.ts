import { CorvinaConnect, CorvinaConnectEventType } from './CorvinaConnect';
import { CorvinaHost } from './CorvinaHost';
import { IJwtAppMap, IMessage, MessageType } from './common';


describe('CorvinaHost', () => {
    let corvinaHost: CorvinaHost;
    
    const iframeUrl = 'http://iframe';
    const jwtApp = new Map() as IJwtAppMap;
    jwtApp.set(iframeUrl, {
        jwt: 'test-jwt',
        iframeOrigin: iframeUrl,
    });
    const username = 'test-user';
    const organizationId = 'test-org-id';
    const organizationResourceId = 'test-org-resource-id';
    const corvinaDomain = 'localhost';
    const corvinaHostUrl = "http://" + corvinaDomain;
    const defaultStandardTime = new Date();
    const brandName = 'TestBrand';

    /** jsdom's postMessage sets neither `source` nor `origin` (TODOs in jsdom's post-message.js): set them as a browser does. */
    const messageEvent = (data: any, source: Window, origin: string): MessageEvent => {
        const event = new MessageEvent('message', { data, origin });
        Object.defineProperty(event, 'source', { value: source });
        return event;
    }

    const patchWindowObjects = ({ mainWindow, iframeWindow, origin = iframeUrl }: { mainWindow: Window, iframeWindow: Window, origin?: string }): { mainWindowFromIFrame: Window, iframeWindow: Window } => {
        // ensure the main window, when posting 
        const postMessageFromIframeHandler = {
            get: function (target: any, prop: any, receiver: any) {
                if (prop === 'postMessage') {
                    return (...args: any[]) => {
                        target.dispatchEvent(new MessageEvent(
                            'message', {
                            data: { ...args[0] },
                            source: iframeWindow,
                            origin,
                        }), args[1]);
                    }
                }
                return Reflect.get(target, prop, receiver);
            },
        };
        const mainWindowFromIFrame = new Proxy(mainWindow, postMessageFromIframeHandler);

        // what the iframe receives comes from the main window, as the iframe sees it, and from its origin
        (iframeWindow as any).postMessage = (message: any) => {
            setTimeout(() => iframeWindow.dispatchEvent(messageEvent({ ...message }, mainWindowFromIFrame, mainWindow.location.origin)));
        }

        return {
            mainWindowFromIFrame,
            iframeWindow,
        }
    }

    /** A client in the same window as the host: what the window posts to itself comes from itself. */
    const patchSameWindow = (): () => void => {
        const jsdomPostMessage = window.postMessage;
        window.postMessage = ((message: any) => {
            setTimeout(() => window.dispatchEvent(messageEvent({ ...message }, window, window.location.origin)));
        }) as any;
        return () => {
            window.postMessage = jsdomPostMessage;
        }
    }

    const tick = () => new Promise(resolve => setTimeout(resolve, 10));


    beforeEach(async () => {
        corvinaHost = await CorvinaHost.create({
            jwtApp,
            username,
            organizationId,
            organizationResourceId,
            corvinaHost: corvinaHostUrl,
            corvinaDomain,
            defaultStandardTime,
            brandName,
        });
    });

    afterEach(() => {
        corvinaHost.dispose();
    });

    it('should initialize CorvinaHost and handle CORVINA_CONNECT_INIT message', () => {
        const iframe = document.createElement('iframe');
        iframe.src = iframeUrl;
        iframe.id = 'corvina-app-connect-test';
        document.body.appendChild(iframe);

        const message: IMessage = {
            type: MessageType.CORVINA_CONNECT_INIT,
            payload: {},
        };

        const event = new MessageEvent('message', {
            data: message,
            origin: iframeUrl,
            source: iframe.contentWindow,
        });

        patchWindowObjects({ mainWindow: window, iframeWindow: iframe.contentWindow! });
        const postMessageMocked = jest.spyOn(iframe.contentWindow!, 'postMessage');

        window.dispatchEvent(event);

        /*
        const responseMessage: IMessage = {
            type: MessageType.CORVINA_CONNECT_INIT_RESPONSE,
            payload: {
                jwt: jwtApp.get(iframeUrl)!.jwt,
                username,
                organizationId,
                organizationResourceId,
                corvinaHost: corvinaHostUrl,
                corvinaDomain,
                theme: undefined,
                defaultStandardTime,
                brandName,
            },
        };
        */

        expect(postMessageMocked).toHaveBeenCalledTimes(1);

        document.body.removeChild(iframe);
    });

    it('should handle IFRAME_HREF_CHANGED message', () => {
        const iframe = document.createElement('iframe');
        iframe.src = iframeUrl;
        iframe.id = 'corvina-app-connect-test';
        document.body.appendChild(iframe);

        const newHref = 'http://localhost/new-path';
        const message: IMessage = {
            type: MessageType.IFRAME_HREF_CHANGED,
            payload: {
                href: newHref,
            },
        };

        const event = new MessageEvent('message', {
            data: message,
            origin: iframeUrl,
            source: iframe.contentWindow,
        });

        window.dispatchEvent(event);

        expect(corvinaHost['_appHref']).toBe(newHref);

        document.body.removeChild(iframe);
    });

    it('host synchronization', async () => {
        const iframe = document.createElement('iframe');
        iframe.src = iframeUrl + '/#/new-path-1'; // Set the iframe src to the desired URL
        iframe.id = 'corvina-app-connect-test';

        document.body.appendChild(iframe);

        const { iframeWindow, mainWindowFromIFrame } = patchWindowObjects({ mainWindow: window, iframeWindow: iframe.contentWindow! });

        const connect = await CorvinaConnect.create({
            corvinaHost: 'http://localhost',
            currentWindow: iframeWindow,
            corvinaHostWindow: mainWindowFromIFrame
        });

        corvinaHost.enableNavigationSync();
        connect.enableNavigationSync();

        connect.on(CorvinaConnectEventType.IFRAME_HREF_CHANGED, ({ href, type }) => {
            iframeWindow.history.pushState({}, '', href);
        });

        iframeWindow.history.pushState({}, '', iframeUrl + '/#/new-path-2');
        // sleep 100ms
        await new Promise(resolve => setTimeout(resolve, 100));

        console.log('window location: ', window.location.href);

        expect(window.location.href).toContain('appHref');
        expect(window.location.href).toContain('new-path-2');

        // the other way around
        window.history.pushState({}, '', 'http://localhost/?appHref=http%3A%2F%2Fiframe%2F%23%2Fnew-path-3');

        await new Promise(resolve => setTimeout(resolve, 100));
        console.log('iframe location: ', iframeWindow.location.href);

        expect(iframeWindow.location.href).toContain('new-path-3');
        expect(iframeWindow.history.length).toBe(3);
        expect(window.history.length).toBe(3);

        // host synchronization without history tracking (using replaceState)
        iframeWindow.history.replaceState({}, '', iframeUrl + '/#/new-path-4');

        await new Promise(resolve => setTimeout(resolve, 100));
        expect(window.location.href).toContain('new-path-4');
        expect(iframeWindow.history.length).toBe(3);
        expect(window.history.length).toBe(3);


        connect.dispose();
        corvinaHost.dispose();

        document.body.removeChild(iframe);
    }, 30000);

    it('send JWT_CHANGED message to target iframes only', async () => {
        // two iframes for different apps on a page
        const iframe1 = document.createElement('iframe');
        const url1 = 'http://iframe1';
        iframe1.src = url1;
        iframe1.id = 'corvina-app-connect-test-1';
        document.body.appendChild(iframe1);

        const iframe2 = document.createElement('iframe');
        const url2 = 'http://iframe2';
        iframe2.src = url2;
        iframe2.id = 'corvina-app-connect-test-2';
        document.body.appendChild(iframe2);

        const { iframeWindow: iframeWindow1, mainWindowFromIFrame: mainWindowFromIFrame1 } = patchWindowObjects({ mainWindow: window, iframeWindow: iframe1.contentWindow!, origin: url1 });
        const { iframeWindow: iframeWindow2, mainWindowFromIFrame: mainWindowFromIFrame2 } = patchWindowObjects({ mainWindow: window, iframeWindow: iframe2.contentWindow!, origin: url2 });

        const connect1 = await CorvinaConnect.create({
            corvinaHost: 'http://localhost',
            currentWindow: iframeWindow1,
            corvinaHostWindow: mainWindowFromIFrame1
        });

        const connect2 = await CorvinaConnect.create({
            corvinaHost: 'http://localhost',
            currentWindow: iframeWindow2,
            corvinaHostWindow: mainWindowFromIFrame2
        });

        const postMessageMocked1 = jest.spyOn(iframe1.contentWindow!, 'postMessage');
        const postMessageMocked2 = jest.spyOn(iframe2.contentWindow!, 'postMessage');
        
        corvinaHost.setJwtApp({
            jwt: 'jwt1',
            iframeOrigin: url1,
        })

        corvinaHost.setJwtApp({
            jwt: 'jwt2',
            iframeOrigin: url2,
        })

        expect(postMessageMocked1).toHaveBeenCalledTimes(1);
        expect(postMessageMocked1).toHaveBeenCalledWith(
            {payload: {jwt: "jwt1"}, type: "JWT_CHANGED"}, {targetOrigin: "http://iframe1/"}
        );
        expect(postMessageMocked2).toHaveBeenCalledTimes(1);
        expect(postMessageMocked2).toHaveBeenCalledWith(
            {payload: {jwt: "jwt2"}, type: "JWT_CHANGED"}, {targetOrigin: "http://iframe2/"}
        );

        // add a second iframe on the page for app1
        const iframe3 = document.createElement('iframe');
        iframe3.src = url1;
        iframe3.id = 'corvina-app-connect-test-3';
        document.body.appendChild(iframe3);

        const { iframeWindow: iframeWindow3, mainWindowFromIFrame: mainWindowFromIFrame3 } = patchWindowObjects({ mainWindow: window, iframeWindow: iframe3.contentWindow!, origin: url1 });

        const connect3 = await CorvinaConnect.create({
            corvinaHost: 'http://localhost',
            currentWindow: iframeWindow3,
            corvinaHostWindow: mainWindowFromIFrame3
        });
        const postMessageMocked3 = jest.spyOn(iframe3.contentWindow!, 'postMessage');
        corvinaHost.setJwtApp({
            jwt: 'jwt1',
            iframeOrigin: url1,
        })

        // the jwt should be sent both to iframe1 and iframe3...
        expect(postMessageMocked3).toHaveBeenCalledTimes(1);
        expect(postMessageMocked3).toHaveBeenCalledWith(
            {payload: {jwt: "jwt1"}, type: "JWT_CHANGED"}, {targetOrigin: "http://iframe1/"}
        );
        expect(postMessageMocked1).toHaveBeenCalledTimes(2);
        expect(postMessageMocked1).toHaveBeenCalledWith(
            {payload: {jwt: "jwt1"}, type: "JWT_CHANGED"}, {targetOrigin: "http://iframe1/"}
        );
        // .. but not to iframe2
        expect(postMessageMocked2).toHaveBeenCalledTimes(1);

        connect1.dispose();
        connect2.dispose();
        CorvinaConnect.dispose();

        document.body.removeChild(iframe1);
        document.body.removeChild(iframe2);
    });

    it('user preferences', async () => {
        const iframe = document.createElement('iframe');
        iframe.src = iframeUrl;
        iframe.id = 'corvina-app-connect-user-pref-test';

        document.body.appendChild(iframe);

        const { iframeWindow, mainWindowFromIFrame } = patchWindowObjects({ mainWindow: window, iframeWindow: iframe.contentWindow! });

        const connect = await CorvinaConnect.create({
            corvinaHost: 'http://localhost',
            currentWindow: iframeWindow,
            corvinaHostWindow: mainWindowFromIFrame
        });

        const kvMap = new Map();
        corvinaHost.onUserPreferenceGetRequest(async (message: MessageEvent<IMessage>) => {
            const { key } = message.data.payload;
            return {
                key,
                value: kvMap.get(key),
            }
        });
        corvinaHost.onUserPreferenceSetRequest(async (message: MessageEvent<IMessage>) => {
            const { key, value } = message.data.payload;
            kvMap.set(key, value);
        });

        let preferenceValue = await connect.getUserPreference("prova", 0);
        expect(preferenceValue).toBeUndefined();
        await connect.setUserPreference("prova", "value");
        preferenceValue = await connect.getUserPreference("prova", 0);
        expect(preferenceValue).toEqual("value");

        CorvinaConnect.dispose();
        corvinaHost.dispose();

        document.body.removeChild(iframe);
    }, 10000);

    describe('messages from windows that are not clients', () => {
        const preferenceRequest = { type: MessageType.USER_PREFERENCE_GET_REQUEST, payload: { key: 'k' } };
        let getPreference: jest.Mock;

        beforeEach(() => {
            getPreference = jest.fn(async () => ({ key: 'k', value: 'v' }));
            corvinaHost.onUserPreferenceGetRequest(getPreference);
        });

        const appIframe = (id: string, src?: string): HTMLIFrameElement => {
            const iframe = document.createElement('iframe');
            iframe.id = id;
            if (src) iframe.src = src;
            document.body.appendChild(iframe);
            return iframe;
        };

        it('answers an app iframe in the origin of its src', async () => {
            const iframe = appIframe('corvina-app-connect-test', iframeUrl);
            const reply = jest.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation(() => {});

            window.dispatchEvent(messageEvent(preferenceRequest, iframe.contentWindow!, iframeUrl));
            await tick();

            expect(getPreference).toHaveBeenCalledTimes(1);
            expect(reply).toHaveBeenCalledTimes(1);
            document.body.removeChild(iframe);
        });

        it('ignores an app iframe that posts from another origin than its src', async () => {
            const iframe = appIframe('corvina-app-connect-test', iframeUrl);
            const reply = jest.spyOn(iframe.contentWindow!, 'postMessage');

            window.dispatchEvent(messageEvent(preferenceRequest, iframe.contentWindow!, 'http://evil'));
            await tick();

            expect(getPreference).not.toHaveBeenCalled();
            expect(reply).not.toHaveBeenCalled();
            document.body.removeChild(iframe);
        });

        it('ignores an iframe that is not an app (e.g. an iframe widget onto any URL)', async () => {
            const iframe = appIframe('some-widget', 'http://evil');
            const reply = jest.spyOn(iframe.contentWindow!, 'postMessage');

            window.dispatchEvent(messageEvent(preferenceRequest, iframe.contentWindow!, 'http://evil'));
            window.dispatchEvent(messageEvent({ type: MessageType.CORVINA_CONNECT_INIT, payload: {} }, iframe.contentWindow!, 'http://evil'));
            await tick();

            expect(getPreference).not.toHaveBeenCalled();
            expect(reply).not.toHaveBeenCalled();
            document.body.removeChild(iframe);
        });

        it('ignores a window outside the page (an opener or a popup)', async () => {
            const navigate = jest.fn();
            corvinaHost.onNavigate(navigate);
            const other = { postMessage: jest.fn() } as unknown as Window;

            window.dispatchEvent(messageEvent(preferenceRequest, other, 'http://evil'));
            window.dispatchEvent(messageEvent({ type: MessageType.CORVINA_CONNECT_INIT, payload: {} }, other, 'http://evil'));
            window.dispatchEvent(messageEvent({ type: MessageType.CORVINA_NAVIGATE, payload: { page: 'home' } }, other, 'http://evil'));
            await tick();

            expect(getPreference).not.toHaveBeenCalled();
            expect(navigate).not.toHaveBeenCalled();
            expect(other.postMessage).not.toHaveBeenCalled();
        });

        it('ignores this window posting from another origin', async () => {
            window.dispatchEvent(messageEvent(preferenceRequest, window, 'http://evil'));
            await tick();

            expect(getPreference).not.toHaveBeenCalled();
        });
    });

    describe('client in the same window', () => {
        let restoreWindow: () => void;
        const sameWindow = { corvinaHost: 'http://localhost', currentWindow: window, corvinaHostWindow: window };

        beforeEach(() => {
            CorvinaConnect.dispose();
            restoreWindow = patchSameWindow();
            corvinaHost.setJwtApp({ jwt: 'shell-jwt', iframeOrigin: window.location.origin });
        });

        afterEach(() => {
            CorvinaConnect.dispose();
            restoreWindow();
        });

        it('completes the handshake and receives the host updates', async () => {
            const connect = await CorvinaConnect.create(sameWindow);
            expect(connect.jwt).toBe('shell-jwt');
            expect(connect.organizationResourceId).toBe(organizationResourceId);

            const onJwt = jest.fn();
            const onOrganization = jest.fn();
            const onTheme = jest.fn();
            connect.on(CorvinaConnectEventType.JWT_CHANGED, onJwt);
            connect.on(CorvinaConnectEventType.ORGANIZATION_RESOURCE_ID_CHANGED, onOrganization);
            connect.on(CorvinaConnectEventType.THEME_CHANGED, onTheme);

            corvinaHost.setJwtApp({ jwt: 'shell-jwt-2', iframeOrigin: window.location.origin });
            // a token for an app in another origin is not for the page
            corvinaHost.setJwtApp({ jwt: 'other-app-jwt', iframeOrigin: 'http://iframe1' });
            corvinaHost.organizationResourceId = 'org-2';
            corvinaHost.theme = undefined;
            await tick();

            expect(onJwt.mock.calls).toEqual([['shell-jwt-2']]);
            expect(connect.jwt).toBe('shell-jwt-2');
            expect(onOrganization).toHaveBeenCalledWith('org-2');
            expect(onTheme).toHaveBeenCalledTimes(1);
        });

        it('is not sent anything until a client in the same window completes the handshake', () => {
            const postMessage = jest.spyOn(window, 'postMessage');

            corvinaHost.organizationResourceId = 'org-3';
            corvinaHost.setJwtApp({ jwt: 'shell-jwt-3', iframeOrigin: window.location.origin });

            expect(postMessage).not.toHaveBeenCalled();
        });

        it('ignores messages that do not come from the host', async () => {
            const connect = await CorvinaConnect.create(sameWindow);
            const onJwt = jest.fn();
            connect.on(CorvinaConnectEventType.JWT_CHANGED, onJwt);

            const iframe = document.createElement('iframe');
            document.body.appendChild(iframe);
            const forged = { type: MessageType.JWT_CHANGED, payload: { jwt: 'forged-jwt' } };
            // another iframe in the page posting to the parent window
            window.dispatchEvent(messageEvent(forged, iframe.contentWindow!, 'http://evil'));
            // right window, wrong origin
            window.dispatchEvent(messageEvent(forged, window, 'http://evil'));

            expect(onJwt).not.toHaveBeenCalled();
            expect(connect.jwt).toBe('shell-jwt');

            document.body.removeChild(iframe);
        });

        it('rejects at once when the init response is incomplete', async () => {
            jwtApp.delete(window.location.origin);

            await expect(CorvinaConnect.create({ ...sameWindow, timeoutMs: 60000 })).rejects.toThrow('JWT is required');

            // the failed handshake does not turn on the updates to the window
            const postMessage = jest.spyOn(window, 'postMessage');
            corvinaHost.organizationResourceId = 'org-after-failure';
            expect(postMessage).not.toHaveBeenCalled();
        });

        it('rejects a malformed init response, and lets a later create try again', async () => {
            // no host: the test plays it, with a response that has no payload
            corvinaHost.dispose();
            const created = CorvinaConnect.create({ ...sameWindow, timeoutMs: 60000 });
            await tick();
            window.dispatchEvent(messageEvent({ type: MessageType.CORVINA_CONNECT_INIT_RESPONSE }, window, window.location.origin));

            await expect(created).rejects.toThrow('JWT is required');
            expect((CorvinaConnect as any)._pendingInstance).toBeUndefined();
        });

        it('shares one handshake between concurrent create calls', async () => {
            const postMessage = jest.spyOn(window, 'postMessage');

            const [first, second] = await Promise.all([CorvinaConnect.create(sameWindow), CorvinaConnect.create(sameWindow)]);

            expect(first).toBe(second);
            const inits = postMessage.mock.calls.filter(([message]) => message.type === MessageType.CORVINA_CONNECT_INIT);
            expect(inits).toHaveLength(1);
        });
    });

});
