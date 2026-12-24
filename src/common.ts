export interface IMessage {
    type: string;
    payload: any;
}

/** The fields of the init response a client cannot do without, with the error it reports when one is missing. */
const requiredInitFields: [key: string, error: string][] = [
    ["jwt", "JWT is required"],
    ["username", "Username is required"],
    ["organizationId", "OrganizationId is required"],
    ["organizationResourceId", "OrganizationResourceId is required"],
    ["corvinaDomain", "CorvinaDomain is required"],
];

/** The error for the first required field of the init response that `payload` lacks, if any. */
export function missingInitField(payload: { [key: string]: unknown }): string | undefined {
    return requiredInitFields.find(([key]) => !payload[key])?.[1];
}

export enum MessageType {
    CORVINA_CONNECT_INIT = "CORVINA_CONNECT_INIT",
    CORVINA_CONNECT_INIT_RESPONSE = "CORVINA_CONNECT_INIT_RESPONSE",
    ORGANIZATION_ID_CHANGED = "ORGANIZATION_ID_CHANGED",
    ORGANIZATION_RESOURCE_ID_CHANGED = "ORGANIZATION_RESOURCE_ID_CHANGED",
    JWT_CHANGED = "JWT_CHANGED",
    USER_CHANGED = "USER_CHANGED",
    THEME_CHANGED = "THEME_CHANGED",
    CORVINA_NAVIGATE = "CORVINA_NAVIGATE",
    BRAND_NAME_CHANGED = "BRAND_NAME_CHANGED",
    IFRAME_HREF_CHANGED = "IFRAME_HREF_CHANGED",
    TRANSACTIONS_AUTHORIZATION_REQUEST = "TRANSACTIONS_AUTHORIZATION_REQUEST",
    TRANSACTIONS_AUTHORIZATION_RESPONSE = "TRANSACTIONS_AUTHORIZATION_RESPONSE",
    USER_PREFERENCE_GET_REQUEST = "USER_PREFERENCE_GET_REQUEST",
    USER_PREFERENCE_GET_RESPONSE = "USER_PREFERENCE_GET_RESPONSE",
    USER_PREFERENCE_SET_REQUEST = "USER_PREFERENCE_SET_REQUEST",
    USER_PREFERENCE_SET_RESPONSE = "USER_PREFERENCE_SET_RESPONSE",
    /** App → host: the app's tools for the AI assistant (see appTools.ts). */
    WEBMCP_TOOLS_SET = "WEBMCP_TOOLS_SET",
    /** Host → app: run one of those tools. */
    WEBMCP_TOOL_CALL = "WEBMCP_TOOL_CALL",
    /** App → host: the outcome of a call. */
    WEBMCP_TOOL_RESULT = "WEBMCP_TOOL_RESULT",
    /** Host → app: stop a call. */
    WEBMCP_TOOL_CANCEL = "WEBMCP_TOOL_CANCEL",
    /** Host → app: the user accepted or blocked a plan the app proposed (see appPlans.ts). */
    ASSISTANT_PLAN_DECISION = "ASSISTANT_PLAN_DECISION",
    /** Host → app: the user undid a plan. */
    ASSISTANT_PLAN_UNDO = "ASSISTANT_PLAN_UNDO",
    /** Host → app: the user redid a plan. */
    ASSISTANT_PLAN_REDO = "ASSISTANT_PLAN_REDO",
    /** App → host: the state of a plan after a decision, an undo or a redo, or when the app drops it. */
    ASSISTANT_PLAN_RESULT = "ASSISTANT_PLAN_RESULT",
    /** App → host: whether a plan can be undone or redone now. */
    ASSISTANT_PLAN_HISTORY = "ASSISTANT_PLAN_HISTORY",
    /** Host → app: show what a plan item changes, or stop. */
    ASSISTANT_HIGHLIGHT = "ASSISTANT_HIGHLIGHT",
}

export enum CorvinaPages {
    HOME = "home",
    DIRECT_ACCESS = "directaccess",
    DASHBOARD = "dashboard",
    DEVICE_ACTIVATE = "device-activate",
    DEVICE_MANAGE = "device-manage",
    DEVICE_VPN = "device-vpn",
    LICENSING = "licensing",
    DATA_CONFIGURE = "data-configure",
    DATA_EXPLORE = "data-explore",
    DATA_ALARMS = "data-alarms",
    DATA_NOTIFICATIONS = "data-notifications",
    IAM_ORGANIZATIONS = "iam-organizations",
    IAM_USERS = "iam-users",
    IAM_ROLES = "iam-roles",
    DEALER = "dealer",
    /**
     * @deprecated use LOG instead
     */
    AUDIT = "audit", // deprecated
    LOG = "log",
    TRIGGER = "trigger",
}

export interface IDisposable {
    dispose(): void;
}

export const appHrefQueryString = 'appHref';

export interface IJwtApp {
    jwt: string;
    iframeOrigin: string;
}
export type IJwtAppMap = Map<string, IJwtApp>; // iframeOrigin -> IJwtApp

export interface PreauthorizedCreditTransactionInDTO {
    orderId: string;
    targetWalletId: string;
    amount: number;
    sourceOrgResourceId?: string;
    sourceWalletId?: string;
    description?: string;
    executionMinTime?: Date;
    executionMaxTime?: Date;
    periodicity?: string;
    ordinal?: number;
    executionMaxOrdinal?: number;
    transactionSubjectType?: string;
    transactionSubjectRef?: string;
    transactionSubjectQuantity?: number;
    transactionData?: Map<String, Object>;
}

export interface PreauthorizedCreditTransactionOutDTO {
    orderId: string,
    authorizedBy?: string,
    targetWalletId: string,
    amount: number,
    sourceOrgResourceId?: string,
    sourceWalletId?: string,
    description?: string,
    executionMinTime?: Date,
    executionMaxTime?: Date,
    periodicity?: string,
    ordinal?: number,
    executionMaxOrdinal?: number,
    transactionSubjectType?: string,
    transactionSubjectRef?: string,
    transactionSubjectQuantity?: number,
    transactionData?: Map<String, Object>,
    id: number,
    orgResourceId: string,
    entityId: number,
    entityStringId: string,
    entityType: string,
    state: string,
}

export enum TransactionsAuthorizationDialogResponseMessage {
    AUTHORIZED = "AUTHORIZED",
    USER_REJECTED = "USER_REJECTED",
    ERROR_NO_EMPTY_TRANSACTIONS = "ERROR_NO_EMPTY_TRANSACTIONS",
    ERROR_NO_IN_APP_PURCHASES = "ERROR_NO_IN_APP_PURCHASES",
}

export class TransactionsAuthorizationDialogResponse {
    status!: number;
    payload!: PreauthorizedCreditTransactionOutDTO[] | null;
    msg!: TransactionsAuthorizationDialogResponseMessage;

    constructor(status: number, payload: PreauthorizedCreditTransactionOutDTO[] | null, msg: TransactionsAuthorizationDialogResponseMessage) {
        this.status = status;
        this.payload = payload;
        this.msg = msg;
    }
}
