# README #

## What is this repository for? ##

This library enables an application embedded as an iframe in Corvina to retrieve some information such as JWT, organization id, ... and to perform some actions.  
The iframe id must have a prefix "corvina-app-connect-" and the application must be registered in the Corvina platform.

## How to use this library ##

* OPTION 1: Using npm:

    ```shell
    npm install @corvina/corvina-app-connect
    ```

    then in your code:

    ```javascript
    import { CorvinaConnect, CorvinaConnectEventType } from '@corvina/corvina-app-connect';
    // types are exported from the package root as well
    import type { ITheme } from '@corvina/corvina-app-connect';
    ```

    The package ships ESM and CommonJS builds with type declarations and works with every TypeScript
    `moduleResolution` mode (`bundler`, `node16`/`nodenext`, `node10`). Always import from the package root;
    deep imports such as `@corvina/corvina-app-connect/dist/ITheme` are still supported for backward compatibility.

* OPTION 2: Using script tag:

    ```html
    <script src="https://unpkg.com/@corvina/corvina-app-connect"></script>
    ```

    or using a specific version

    ```html
    <script src="https://unpkg.com/@corvina/corvina-app-connect@0.0.16/dist/index.umd.min.js"></script>
    ```

    then in your code:

    ```javascript
    let { CorvinaHost, CorvinaConnect } = $corvina;
    ```

* OPTION 3: Using script tag of type module

    ```html
    <script type="module">
        import { CorvinaHost, CorvinaConnect } from 'https://unpkg.com/@corvina/corvina-app-connect@0.0.16/dist/index.min.mjs';
    </script>
    ```

Then you can create an instance of CorvinaConnect and use it to retrieve the information you need:

```javascript
let connect = await CorvinaConnect.create({ corvinaHost: "https://app.corvina.io", corvinaHostWindow: window.parent });
let jwt = connect.jwt;
let organizationId = connect.organizationId;

connect.on(CorvinaConnectEventType.ORGANIZATION_ID_CHANGED, (organizationId: string) => {
    console.log(`Organization ID changed to ${organizationId}`)
});

connect.on(CorvinaConnectEventType.JWT_CHANGED, (jwt: string) => {
    console.log(`JWT changed to ${jwt}`)
});
```

You can also trigger a navigation inside Corvina Platform in this way:

```javascript
// navigate to the dashboard, same as clicking on the dashboard button in the Corvina menu
connect.navigateTo(CorvinaPages.DASHBOARD);
// navigate to custom page with parameters
connect.navigateTo("/another-page?param1=value1&param2=value2");
```

`CorvinaConnect` only accepts messages from `corvinaHostWindow` and from the origin of `corvinaHost`: other iframes in
the page cannot send it events.

## Same window ##

An application rendered by the Corvina page itself, not in an iframe, connects to the host in its own window:

```javascript
let connect = await CorvinaConnect.create({ corvinaHost: location.origin, corvinaHostWindow: window });
```

- The host answers with the JWT it has for its own origin: the host page sets it with
  `corvinaHost.setJwtApp({ jwt, iframeOrigin: location.origin })` before the application connects.
- After the handshake, the host also sends its updates (JWT, organization, user, theme, brand name) to its own window.
- Do not call `enableNavigationSync` in the same window: the host page already owns the URL, and a second watcher would
  patch its `history` again. Use `navigateTo` to change the host route.

## Navigation synchronization ##

The library provides a way to synchronize the navigation between the application and Corvina Platform.

When enabled, the internal location of the application can be exposed as query parameter `appHref` in the iframe URL.

This feature must be explicitly enabled from the application side by calling `enableNavigationSync`.

Once enable, app location is automatically exposed through the `appHref` query parameter, and  the app can listen to the 
`IFRAME_HREF_CHANGED` event to update its location.

```javascript
connect.enableNavigationSync();

connect.on(CorvinaConnectEventType.IFRAME_HREF_CHANGED, ({ href, type }) => {
    iframeWindow.history.pushState({}, '', href);
});
```

## Getting/setting user preferences

Through this library you can access the user preferences stored in Corvina Platform. The preferences are stored in a key/value map, and you can get/set them using the following methods:

```javascript
// get a preference
let preference = await connect.getUserPreference("key");
// set a preference
await connect.setUserPreference("key", "value");
```

These functions are asynchronous and return a promise. By default an error is thrown if the async operation takes more than 10 seconds.

If the key is missing the value returned is `undefined`.

## Tools for the AI assistant

An app can publish tools for Corvina's AI assistant: the agent in the assistant panel, and agents outside the page (Claude, ChatGPT…) that reach Corvina through WebMCP. The app does not register them in its own page. It sends them to Corvina, which registers them next to its own tools and sends each call back to the app.

```javascript
import { CorvinaConnect } from "@corvina/corvina-app-connect";

const connect = await CorvinaConnect.create({ corvinaHost: "/" });

connect.publishTools(
    [
        {
            name: "ota_list_recipes",
            description: "Lists the recipes of the organization: name, latest version, modules.",
            inputSchema: { type: "object", properties: { search: { type: "string" } } },
            readOnly: true,
            execute: async ({ search }, signal) => api.listRecipes({ search, signal }),
        },
    ],
    { key: "recipes", section: "Recipes" }
);
```

- Call `publishTools` with the complete list every time the page changes: the new list replaces the old one. An empty list withdraws the tools. `dispose()` withdraws them too. When the list cannot be sent (for example a function in an `inputSchema`), `publishTools` throws and the tools published before stay in use, in the app and in Corvina.
- A name has letters, digits and `_`, at most 64 characters, and starts with the app's prefix (`ota_`). The `inputSchema` is a JSON Schema with `type: "object"`. `readOnly: true` means the tool changes nothing.
- `execute` returns a plain value: it goes to Corvina with `postMessage`, so functions and class instances with methods cannot be sent. A thrown error reaches the agent as the error of the call. `signal` aborts when Corvina cancels the call, for example when the user stops the agent.
- The context tells Corvina where the user is: `key` identifies what is open (the assistant keeps one chat per key), `section` names the page, and `dirty: true` says that the page has changes the user did not save.

On the Corvina side, `CorvinaHost` passes the tools on and runs the calls:

```javascript
host.onAppTools((origin, { tools, context }) => registry.setAppTools(origin, tools, context));
const output = await host.callAppTool(origin, "ota_list_recipes", { search: "cnc" }, { signal, timeoutMs: 60000 });
host.forgetAppTools(origin); // the app's iframe was removed
```

Only app iframes (id starting with `corvina-app-connect-`, in the origin of their `src`) can publish tools, and only the window a call went to can answer it. Every message carries `protocol: 1`; a message with another version is ignored.

Corvina keeps one list of tools per origin. When two iframes of the same origin publish tools, Corvina uses the last one that published: its calls, plans and answers go to that window only, and an empty list from the other iframe does not withdraw its tools. An app should publish tools from one iframe only, usually its page.

### Plans

A tool that changes something does not change it at once. It proposes a plan: the app checks the changes, keeps the plan and returns `planProposal(...)`, without changing anything. Corvina shows the plan in the assistant panel and keeps the agent's call open until the user decides. Only a click of the user accepts, blocks, undoes or redoes a plan: the agent has no tool for that.

```javascript
import { planProposal } from "@corvina/corvina-app-connect";

const proposeTool = {
    name: "ota_propose_recipe_plan",
    description: "Proposes changes to the open recipe draft. The user accepts or blocks them in Corvina.",
    inputSchema: { type: "object", properties: { commands: { type: "array" } } },
    readOnly: false,
    execute: async ({ commands }) => {
        const plan = draft.check(commands); // throws, or returns the problems, when the commands are not valid
        return planProposal({
            planId: plan.id,
            summary: "Add the HMI runtime",
            view: { groups: [{ kind: "add", items: [{ title: "Module HMI Runtime 2.4.1", target: "module:HMI Runtime" }] }] },
        });
    },
};

connect.handlePlans({
    decide: (planId, decision) => draft.decide(planId, decision), // { planId, status: "applied" | "blocked" | "expired" | "failed", reason? }
    undo: (planId) => draft.undo(planId),                         // { planId, status: "undone" | "failed", reason? }
    redo: (planId) => draft.redo(planId),                         // { planId, status: "applied" | "failed", reason? }
    highlight: (target) => drawer.highlight(target),              // the user points at a plan item; null when they stop
});

connect.sendPlanResult({ planId, status: "expired", reason: "The draft changed" }); // the app dropped the plan
connect.publishPlanHistory({ canUndo: false, canRedo: false, reason: "The draft changed" });
```

- The view has groups of items (`add`, `change`, `remove`, `other`); an item has a `title` and optionally `detail`, `before` and `after`, `code`, and a `target` that comes back with `highlight`.
- Before it applies a plan, the app checks that the draft is still the one the plan started from; if not, it answers `expired`.
- A handler that throws, or is missing, answers `failed` with the reason.

On the Corvina side:

```javascript
const plan = readPlanProposal(output);                   // the plan in a tool's result, or undefined
const result = await host.decideAppPlan(origin, plan.planId, "accept");
await host.undoAppPlan(origin, plan.planId);
await host.redoAppPlan(origin, plan.planId);
host.highlightInApp(origin, "module:HMI Runtime");
host.onAppPlanResult((origin, result) => { /* also plans the app dropped: status "expired" */ });
host.onAppPlanHistory((origin, { canUndo, canRedo, reason }) => { /* enable the panel's buttons */ });
```

The messages are `ASSISTANT_PLAN_DECISION`, `ASSISTANT_PLAN_UNDO`, `ASSISTANT_PLAN_REDO` and `ASSISTANT_HIGHLIGHT` (Corvina → app), `ASSISTANT_PLAN_RESULT` and `ASSISTANT_PLAN_HISTORY` (app → Corvina), all with `protocol: 1`.

The answers of the app carry no request id, so Corvina sends one request at a time for each plan: `decideAppPlan`, `undoAppPlan` and `redoAppPlan` reject while a request on the same plan waits for the app's answer. Wait for the answer before the next request on the same plan.

## In-app purchases

Credits are the unit of currency used within the Corvina platform for in-app purchases. Applications can use this library to authorize transactions involving credits. By integrating the provided interface, apps can process payments and manage credit-based transactions, ensuring a seamless user experience for purchasing services or features.

This feature is triggered on demand by calling 
```javascript
connect.promptPreauthorizedTransactionAuthorization(transactions)
```
with _transactions_ defined as `PreauthorizedCreditTransactionInDTO[]`, a list of credit transactions. It prompts a dialog containing details about the total credits and the detail of each transaction, with the possibility to authorize or reject them.

The response by the user is returned as an event, which we must listen to as 
```javascript
connect.off(CorvinaConnectEventType.TRANSACTIONS_AUTHORIZATION_RESPONSE); // turn off any previous handler

connect.on(CorvinaConnectEventType.TRANSACTIONS_AUTHORIZATION_RESPONSE, (response: TransactionsAuthorizationDialogResponse) => {
    // your logic
    // ...
    connect.off(CorvinaConnectEventType.TRANSACTIONS_AUTHORIZATION_RESPONSE); // turn off handler once done
});
```

If the user (pre)authorize the transactions, the response contains `PreauthorizedCreditTransactionOutDTO[]` as payload, otherwise it is null. Response contains also a numerical status (HTTP status code like) and a message describing the event.

```javascript
TransactionsAuthorizationDialogResponse {
    status!: number;
    payload!: PreauthorizedCreditTransactionOutDTO[] | null;
    msg!: TransactionsAuthorizationDialogResponseMessage;
}
```

## How to run the tests ##

* Run `npm run test`
* Open <http://127.0.0.1:8080/commonjs/index.test.html> in your browser

## How to deploy a new version ##

* Create a GitHub release with tag `X.Y.Z` (or `X.Y.Z-beta.N` marked as pre-release, published under the `beta` dist-tag)
* The [Publish](.github/workflows/publish.yaml) workflow tests, builds and publishes the package on npm, then bumps `version` in `package.json` on `master`
