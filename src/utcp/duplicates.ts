/**
 * Manifest tools that are already covered by a hand-written tool of this server.
 *
 * Key: UTCP manifest tool name, value: the native MCP tool that should be preferred.
 * In mode "all" these manifest tools are not registered; in mode "meta" utcp-search and
 * utcp-describe point to the native tool instead. The native tools add validation, richer
 * descriptions and response shaping on top of the same REST endpoints.
 *
 * Derived by matching the endpoints used in SimplifierClient against the manifest URLs.
 */
export const NATIVE_EQUIVALENTS: Readonly<Record<string, string>> = {
  // Business objects
  bo_server_list: "businessobject-list",
  bo_get: "businessobject-get",
  bo_create: "businessobject-update",
  bo_update: "businessobject-update",
  bo_delete: "businessobject-delete",
  bo_function_list: "businessobject-get",
  bo_function_get: "businessobject-function-get",
  bo_function_create: "businessobject-function-update",
  bo_function_update: "businessobject-function-update",
  bo_function_delete: "businessobject-function-delete",
  // Connectors
  connector_list: "connector-list",
  connector_get: "connector-get",
  connector_create: "connector-update",
  connector_update: "connector-update",
  connector_delete: "connector-delete",
  connector_call_list: "connector-call-list",
  connector_call_get: "connector-call-get",
  connector_call_create: "connector-call-update",
  connector_call_update: "connector-call-update",
  connector_call_delete: "connector-call-delete",
  connector_wizard_suggestions_detailed: "connector-wizard-rfc-create",
  connector_wizard_generate: "connector-wizard-rfc-create",
  // Data types
  datatype_list: "datatype-list",
  datatype_get: "datatype-get",
  datatype_create: "datatype-update",
  datatype_update: "datatype-update",
  datatype_delete: "datatype-delete",
  // Login methods / OAuth clients
  login_method_list: "loginmethod-list",
  login_method_get: "loginmethod-get",
  login_method_create: "loginmethod-update",
  login_method_update: "loginmethod-update",
  oauth2_client_list: "oauthclient-list",
  // SAP systems
  sap_system_list: "sap-system-list",
  sap_system_get: "sap-system-get",
  sap_system_create: "sap-system-update",
  sap_system_update: "sap-system-update",
  sap_system_delete: "sap-system-delete",
  // Logging
  application_log_list: "logging-list",
  application_log_pages: "logging-list",
  application_log_entry_get: "logging-list",
  // AI apps
  ai_app_deploy: "ai-app-deploy",
  ai_app_get_deployed_source: "ai-app-deployed-source-get",
};
