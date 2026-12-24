/**
 * Tools an app publishes for Corvina's AI assistant (WebMCP), and the messages that carry them
 * between the app and the host. The host registers them where the agents look for them and sends
 * each call back to the app: the app does not register them in its own page.
 */

/** Version of the messages below. Both sides ignore a message with a version they do not know. */
export const APP_TOOLS_PROTOCOL = 1;

/** A tool as the host sees it: everything but the code that runs it. */
export interface AppToolDefinition {
    /** Letters, digits and `_`, at most 64 characters, starting with the app's prefix (e.g. `ota_`). */
    name: string;
    /** What the tool does and when to call it, for the agent. */
    description: string;
    /** JSON Schema of the input: an object schema with `properties`. */
    inputSchema: Record<string, unknown>;
    /** The tool reads only: it changes nothing and needs no confirmation. */
    readOnly: boolean;
}

/** A tool as the app writes it. */
export interface AppTool<I = any> extends AppToolDefinition {
    /**
     * Runs a call. The value returned goes to the host with `postMessage`, so it must be a plain
     * value (no functions, no class instances with methods). `signal` aborts when the host cancels
     * the call, e.g. because the user stopped the agent.
     */
    execute(input: I, signal: AbortSignal): Promise<unknown>;
}

/** Where the user is in the app, sent with every tool list. */
export interface AppToolsContext {
    /** Identifies what is open (e.g. a recipe id): the assistant keeps one chat per key. */
    key?: string;
    /** A short name of the page, for the user and the agent (e.g. "Recipes"). */
    section?: string;
    /** The page has changes the user did not save: the host asks before it navigates away. */
    dirty?: boolean;
}

/** App → host: the complete list of the app's tools now. An empty list withdraws them all. */
export interface AppToolsSetPayload {
    protocol: number;
    tools: AppToolDefinition[];
    context: AppToolsContext;
}

/** Host → app: run one tool. */
export interface AppToolCallPayload {
    protocol: number;
    callId: string;
    name: string;
    input: unknown;
}

/** App → host: the outcome of one call. */
export interface AppToolResultPayload {
    protocol: number;
    callId: string;
    ok: boolean;
    output?: unknown;
    /** Why the call failed, when not ok. */
    error?: string;
}

/** Host → app: stop a call that has not answered yet. */
export interface AppToolCancelPayload {
    protocol: number;
    callId: string;
}

/** WebMCP's own limit on tool names. */
const TOOL_NAME = /^[A-Za-z0-9_]{1,64}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** Why `tool` cannot be published, or undefined when it can. */
export function invalidToolReason(tool: unknown): string | undefined {
    if (!isObject(tool)) {
        return "a tool must be an object";
    }
    if (typeof tool.name !== "string" || !TOOL_NAME.test(tool.name)) {
        return `invalid tool name ${JSON.stringify(tool.name)}: use letters, digits and _, at most 64 characters`;
    }
    if (typeof tool.description !== "string" || !tool.description.trim()) {
        return `tool ${tool.name} has no description`;
    }
    if (!isObject(tool.inputSchema) || tool.inputSchema.type !== "object") {
        return `tool ${tool.name}: inputSchema must be a JSON Schema with type "object"`;
    }
    if (typeof tool.readOnly !== "boolean") {
        return `tool ${tool.name}: readOnly must be true or false`;
    }
    return undefined;
}

/** Only the fields the host needs, so no function or extra field is posted. */
export function toolDefinition(tool: AppToolDefinition): AppToolDefinition {
    return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema, readOnly: tool.readOnly };
}

/** Only the known fields of a context, with the right types. */
export function cleanContext(context: unknown): AppToolsContext {
    if (!isObject(context)) {
        return {};
    }
    const clean: AppToolsContext = {};
    if (typeof context.key === "string") clean.key = context.key;
    if (typeof context.section === "string") clean.section = context.section;
    if (typeof context.dirty === "boolean") clean.dirty = context.dirty;
    return clean;
}

/**
 * The message of an error, as the other side shows it to the agent. It never throws: it runs while a failure is
 * reported, and a value JSON cannot write (a BigInt, an object that contains itself) must not stop the report.
 */
export function errorText(error: unknown): string {
    if (error instanceof Error) {
        return error.message || error.name;
    }
    if (typeof error === "string") {
        return error;
    }
    try {
        return JSON.stringify(error) ?? String(error);
    } catch {
        try {
            return String(error);
        } catch {
            return "the tool failed";
        }
    }
}
