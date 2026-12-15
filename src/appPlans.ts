/**
 * Plans an app proposes through one of its tools, and the messages with which the host tells the app what the user
 * decided in Corvina's assistant panel.
 *
 * An agent proposes changes by calling a tool of the app (e.g. `ota_propose_recipe_plan`). The app checks them, keeps
 * the plan and returns `planProposal(...)` as the result of the tool, without changing anything. The host shows the
 * plan in its panel and keeps the agent's call open. Only a click of the user sends `ASSISTANT_PLAN_DECISION`; the app
 * applies the plan, or not, and answers `ASSISTANT_PLAN_RESULT`. Undo and redo work the same way. The agent has no tool
 * to accept, undo or redo a plan.
 */
import { APP_TOOLS_PROTOCOL } from "./appTools";

/** The kinds of groups of a plan view, as the panel's plan card shows them. */
export type AppPlanGroupKind = "add" | "change" | "remove" | "other";

/** One change of a plan, as the user sees it. */
export interface AppPlanItem {
    title: string;
    detail?: string;
    /** A value that changes, before → after. */
    before?: string;
    after?: string;
    /** Code or YAML, in monospace. */
    code?: string;
    /** What the item changes in the app; sent back with `ASSISTANT_HIGHLIGHT` while the user points at the item. */
    target?: string;
}

export interface AppPlanGroup {
    kind: AppPlanGroupKind;
    items: AppPlanItem[];
}

/** A plan as the panel shows it. */
export interface AppPlanView {
    groups: AppPlanGroup[];
    /** Lines under the plan. */
    notes?: string[];
    warnings?: string[];
}

/** What the app returns from its tool to propose a plan. */
export interface AppPlanProposal {
    protocol: number;
    /** Unique in the app: the decision, undo and redo name the plan with it. */
    planId: string;
    /** One sentence on what the plan does, for the user. */
    summary: string;
    view: AppPlanView;
}

export type AppPlanDecision = "accept" | "block";

/** The state of a plan after a decision, an undo or a redo, or when the app drops it. */
export type AppPlanStatus = "applied" | "blocked" | "undone" | "expired" | "failed";

export interface AppPlanResult {
    planId: string;
    status: AppPlanStatus;
    /** Why the plan is not applied, or not undone, e.g. "The draft changed". */
    reason?: string;
}

/** Whether the user can undo or redo a plan of the app now, e.g. false after the user changed the draft by hand. */
export interface AppPlanHistory {
    canUndo: boolean;
    canRedo: boolean;
    /** Why one of them is not possible. */
    reason?: string;
}

/** Host → app: what the user chose for a plan. Sent only after a click of the user. */
export interface AppPlanDecisionPayload {
    protocol: number;
    planId: string;
    decision: AppPlanDecision;
}

/** Host → app: undo, or redo, a plan the user accepted. */
export interface AppPlanCommandPayload {
    protocol: number;
    planId: string;
}

/** App → host: the answer to a decision, an undo or a redo; or, on its own, a plan the app dropped (`expired`). */
export interface AppPlanResultPayload extends AppPlanResult {
    protocol: number;
}

/** App → host: what can be undone or redone now. */
export interface AppPlanHistoryPayload extends AppPlanHistory {
    protocol: number;
}

/** Host → app: the target of the plan item the user points at, or null when they stop. */
export interface AppHighlightPayload {
    protocol: number;
    target: string | null;
}

/** What the app does with the messages above (`CorvinaConnect.handlePlans`). */
export interface AppPlanHandlers {
    /** Applies (accept) or drops (block) the plan; resolves with `applied`, `blocked`, `expired` or `failed`. */
    decide(planId: string, decision: AppPlanDecision): AppPlanResult | Promise<AppPlanResult>;
    /** Resolves with `undone`, or `failed` with the reason. */
    undo(planId: string): AppPlanResult | Promise<AppPlanResult>;
    /** Resolves with `applied`, or `failed` with the reason. */
    redo(planId: string): AppPlanResult | Promise<AppPlanResult>;
    /** Shows, or stops showing, what a plan item changes. */
    highlight?(target: string | null): void;
}

/** The field of a tool's result that carries a plan. */
export const PLAN_PROPOSAL_FIELD = "assistantPlan";

const STATUSES: AppPlanStatus[] = ["applied", "blocked", "undone", "expired", "failed"];
const GROUP_KINDS: AppPlanGroupKind[] = ["add", "change", "remove", "other"];

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const optionalText = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/**
 * The result of a tool that proposes a plan: return it from the tool's `execute`. The host shows the plan and answers
 * the agent when the user decided.
 */
export function planProposal(plan: { planId: string; summary: string; view: AppPlanView }): { [PLAN_PROPOSAL_FIELD]: AppPlanProposal } {
    if (typeof plan.planId !== "string" || !plan.planId) {
        throw new Error("CorvinaConnect: a plan needs a planId");
    }
    return { [PLAN_PROPOSAL_FIELD]: { protocol: APP_TOOLS_PROTOCOL, planId: plan.planId, summary: plan.summary, view: cleanPlanView(plan.view) } };
}

/** The plan in a tool's result, with only known fields; undefined when the result proposes none. */
export function readPlanProposal(output: unknown): AppPlanProposal | undefined {
    const plan = isObject(output) ? output[PLAN_PROPOSAL_FIELD] : undefined;
    if (!isObject(plan) || plan.protocol !== APP_TOOLS_PROTOCOL || typeof plan.planId !== "string" || !plan.planId) {
        return undefined;
    }
    return { protocol: APP_TOOLS_PROTOCOL, planId: plan.planId, summary: optionalText(plan.summary) ?? "", view: cleanPlanView(plan.view) };
}

/** Only the known fields of a plan view, with the right types; an unknown group kind becomes `other`. */
export function cleanPlanView(view: unknown): AppPlanView {
    const groups = isObject(view) && Array.isArray(view.groups) ? view.groups : [];
    return {
        groups: groups.filter(isObject).map((group) => ({
            kind: GROUP_KINDS.includes(group.kind as AppPlanGroupKind) ? (group.kind as AppPlanGroupKind) : "other",
            items: (Array.isArray(group.items) ? group.items : []).filter(isObject).map((item) => {
                const clean: AppPlanItem = { title: optionalText(item.title) ?? "" };
                for (const key of ["detail", "before", "after", "code", "target"] as const) {
                    const text = optionalText(item[key]);
                    if (text !== undefined) clean[key] = text;
                }
                return clean;
            }),
        })),
        notes: isObject(view) ? texts(view.notes) : [],
        warnings: isObject(view) ? texts(view.warnings) : [],
    };
}

/** A plan result with only known fields; undefined when it is not one. */
export function cleanPlanResult(result: unknown): AppPlanResult | undefined {
    if (!isObject(result) || typeof result.planId !== "string" || !STATUSES.includes(result.status as AppPlanStatus)) {
        return undefined;
    }
    const clean: AppPlanResult = { planId: result.planId, status: result.status as AppPlanStatus };
    const reason = optionalText(result.reason);
    if (reason) clean.reason = reason;
    return clean;
}

/** A plan history with only known fields; undefined when it is not one. */
export function cleanPlanHistory(history: unknown): AppPlanHistory | undefined {
    if (!isObject(history) || typeof history.canUndo !== "boolean" || typeof history.canRedo !== "boolean") {
        return undefined;
    }
    const clean: AppPlanHistory = { canUndo: history.canUndo, canRedo: history.canRedo };
    const reason = optionalText(history.reason);
    if (reason) clean.reason = reason;
    return clean;
}
