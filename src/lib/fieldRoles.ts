/** [role, label shown in the app, required Asana field type] */
export const INTAKE_ROLES: [string, string, string][] = [
  ["client_selection", "Client Selection (agency dropdown)", "enum"],
  ["campaign_month", "Campaign Month", "date"],
  ["client_code", "Client Code", "text"],
  ["official_client_name", "Official Client Name", "text"],
  ["agency", "Agency", "enum"],
  ["client_verification", "Client Verification", "enum"],
  ["client_record", "Client Record (reference, optional)", "reference"],
  ["new_client_name", "New Client Name", "text"],
  ["new_client_website", "New Client Website", "text"],
  ["new_client_city", "New Client City", "text"],
  ["new_client_state", "New Client State", "text"],
  ["product", "Product / campaign type (optional suffix)", "enum"],
];
export const DIRECTORY_ROLES: [string, string, string][] = [
  ["directory_client_code", "Client Code", "text"], ["directory_agency", "Agency", "enum"], ["directory_status", "Client Status", "enum"],
  ["directory_industry", "Industry", "enum"], ["directory_tier", "Automotive Tier", "enum"], ["directory_website", "Client Website", "text"],
  ["directory_street", "Client Street Address", "text"], ["directory_city", "Client City", "text"], ["directory_state", "Client State", "text"],
  ["directory_dealer_group", "Dealer Group", "text"], ["directory_oem", "OEM", "enum"], ["directory_sales_rep", "Sales Representative", "people"],
  ["directory_aliases", "Client Aliases", "text"], ["directory_date_added", "Client Date Added", "date"],
];

export const ROLE_TYPES: Record<string, string> = Object.fromEntries([...INTAKE_ROLES, ...DIRECTORY_ROLES].map(([r, , t]) => [r, t]));
export const ROLE_LABELS: Record<string, string> = Object.fromEntries([...INTAKE_ROLES, ...DIRECTORY_ROLES].map(([r, l]) => [r, l]));
