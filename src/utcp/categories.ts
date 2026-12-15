import type { UtcpTool } from "./manifest.js";

export interface UtcpCategory {
  id: string;
  title: string;
  description: string;
}

/**
 * Curated categories for the UTCP manifest tools. The manifest's own tags are not suitable as
 * categories (near-duplicates like application/applications, very broad tags like "management"),
 * so every tool is mapped to exactly one of these. Order = display order.
 */
export const CATEGORIES: readonly UtcpCategory[] = [
  { id: "connectors", title: "Connectors", description: "Connectors and connector calls (REST, SOAP, SQL, SAP RFC, OData), call wizards, executing connectors, OData proxy queries" },
  { id: "business-objects", title: "Business Objects", description: "Server and client business objects and their functions, versions, executing business objects, scheduled jobs" },
  { id: "applications", title: "Applications", description: "Applications and modules: create, copy, update, delete, download, dependencies, templates" },
  { id: "ai-apps", title: "AI Apps", description: "AI apps: source files, assets, resources, chat files, tests, deploy, custom instructions, feedback" },
  { id: "business-agents", title: "Business Agents", description: "Business agents, their knowledge files and model providers" },
  { id: "transport", title: "Transport", description: "Transport requests and collections, export, import (upload, start, status, history), remote import" },
  { id: "users", title: "Users & Groups", description: "Users (create, update, delete, unblock, passwords, current user, avatar), groups, languages" },
  { id: "roles", title: "Roles & Permissions", description: "Standard roles, business roles, project role templates and assignments, app roles" },
  { id: "authentication", title: "Authentication", description: "API tokens, session tokens, login methods, OAuth clients, identity providers (auth settings), password policy" },
  { id: "workflows", title: "Workflows", description: "Workflow designs, instances, user tasks (claim, submit, draft, comments), step back" },
  { id: "monitoring", title: "Monitoring & Logs", description: "Monitoring log entries, application logs, server log files, log levels" },
  { id: "data-model", title: "Data Model", description: "Data types and DB Designer schemas (create, deploy, OData metadata)" },
  { id: "sap-systems", title: "SAP Systems", description: "SAP system connections: create, copy, update, delete, ping" },
  { id: "projects", title: "Projects", description: "Projects: list, get, create, update, delete" },
  { id: "platform", title: "Platform", description: "Artifact search, version/build/license, server settings, feature flags, plugins and plugin secrets, libraries and npm packages, tags, cross references, e-mail, push notifications, translation" },
];

export const FALLBACK_CATEGORY = "platform";

/** Name-based rules win over tags (checked in order). */
const NAME_RULES: ReadonlyArray<[RegExp, string]> = [
  [/^ai_app_/, "ai-apps"],
  [/^(model_provider|business_agent)/, "business-agents"],
  [/^job_/, "business-objects"],
  [/^(project_role_|business_role_|app_roles_)/, "roles"],
  [/^(get_template|list_folder_templates|render_template|template_create)$/, "applications"],
  [/^(login_entries|gen_token|token_lifetime_get|get_identity_providers|get_password_policy)$/, "authentication"],
  [/^language_list$/, "users"],
  [/^crossref_/, "platform"],
];

/** Tag -> category (first matching tag of a tool, in this order). */
const TAG_RULES: ReadonlyArray<[string, string]> = [
  ["transport", "transport"],
  ["connector", "connectors"],
  ["business-object", "business-objects"],
  ["applications", "applications"],
  ["application", "applications"],
  ["users", "users"],
  ["groups", "users"],
  ["roles", "roles"],
  ["app-roles", "roles"],
  ["authentication", "authentication"],
  ["login-methods", "authentication"],
  ["login-method", "authentication"],
  ["workflow", "workflows"],
  ["workflows", "workflows"],
  ["monitoring", "monitoring"],
  ["db-designer", "data-model"],
  ["datatypes", "data-model"],
  ["sap-systems", "sap-systems"],
  ["projects", "projects"],
  ["jobs", "business-objects"],
];

const CATEGORY_IDS = new Set(CATEGORIES.map(c => c.id));

export function isCategory(id: string): boolean {
  return CATEGORY_IDS.has(id);
}

export function categoryOf(tool: Pick<UtcpTool, "name" | "tags">): string {
  for (const [pattern, category] of NAME_RULES) {
    if (pattern.test(tool.name)) return category;
  }
  for (const [tag, category] of TAG_RULES) {
    if (tool.tags.includes(tag)) return category;
  }
  return FALLBACK_CATEGORY;
}

export function getCategory(id: string): UtcpCategory | undefined {
  return CATEGORIES.find(c => c.id === id);
}
