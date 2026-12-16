// Minimal typings for the parts of the Asana REST API this app uses.
// Reference: https://developers.asana.com/reference

export interface AsanaCompact { gid: string; name?: string; resource_type?: string }

export interface AsanaEnumOption {
  gid: string;
  name: string;
  enabled: boolean;
  color?: string | null;
}

export interface AsanaCustomFieldDef {
  gid: string;
  name: string;
  resource_subtype: string; // text | number | enum | multi_enum | date | people | reference | ...
  type?: string;
  is_global_to_workspace?: boolean;
  enum_options?: AsanaEnumOption[];
  description?: string;
  has_notifications_enabled?: boolean;
  created_by?: AsanaCompact | null;
}

export interface AsanaCustomFieldValue {
  gid: string;
  name: string;
  resource_subtype: string;
  display_value: string | null;
  text_value?: string | null;
  number_value?: number | null;
  enum_value?: AsanaEnumOption | null;
  multi_enum_values?: AsanaEnumOption[];
  date_value?: { date: string | null; date_time: string | null } | null;
  people_value?: AsanaCompact[];
  reference_value?: AsanaCompact[];
}

export interface AsanaTask {
  gid: string;
  name: string;
  resource_subtype?: string;
  created_at?: string;
  modified_at?: string;
  completed?: boolean;
  completed_at?: string | null;
  notes?: string;
  parent?: AsanaCompact | null;
  permalink_url?: string;
  memberships?: { project: AsanaCompact; section?: AsanaCompact }[];
  custom_fields?: AsanaCustomFieldValue[];
  created_by?: AsanaCompact | null;
}

export interface AsanaProject {
  gid: string;
  name: string;
  archived?: boolean;
  team?: AsanaCompact | null;
  workspace?: AsanaCompact;
  permalink_url?: string;
  created_at?: string;
  modified_at?: string;
}

export interface AsanaCustomFieldSetting {
  gid: string;
  custom_field: AsanaCustomFieldDef;
  is_important?: boolean;
  project?: AsanaCompact;
}

export interface AsanaWebhookEvent {
  action: string; // added | changed | removed | deleted | undeleted
  resource: { gid: string; resource_type: string; resource_subtype?: string };
  parent?: { gid: string; resource_type: string } | null;
  created_at: string;
  user?: { gid: string } | null;
  change?: { field: string; action: string; new_value?: unknown } | null;
}
