import {
  IconActivity,
  IconAlertCircle,
  IconAlignLeft,
  IconArrowsJoin2,
  IconBolt,
  IconBox,
  IconBriefcase,
  IconBuilding,
  IconCalendar,
  IconCalendarTime,
  IconCash,
  IconCircleCaretDown,
  IconFileImport,
  IconFileText,
  IconFolder,
  IconHash,
  IconHome,
  IconKey,
  IconLetterCase,
  IconLink,
  IconList,
  IconMail,
  IconMapPin,
  IconPhone,
  IconSchema,
  IconSettings,
  IconStar,
  IconTable,
  IconTag,
  IconTags,
  IconToggleLeft,
  IconTruck,
  IconUser,
  IconUserCheck,
  IconUsers,
  IconUsersGroup,
  IconWebhook,
  type Icon,
} from "@tabler/icons-react";

/**
 * Icon names are data (from `GET /panel`) and components are code, so the
 * mapping lives here, once, for the sidebar and the palette. An unknown
 * name falls back rather than failing: a navigation entry or a model with
 * the wrong icon is a glyph to fix, not a panel that will not draw.
 */
const icons: Record<string, Icon> = {
  users: IconUsers,
  phone: IconPhone,
  "user-check": IconUserCheck,
  list: IconList,
  "file-import": IconFileImport,
  briefcase: IconBriefcase,
  building: IconBuilding,
  "alert-circle": IconAlertCircle,
  settings: IconSettings,
  "users-group": IconUsersGroup,
  schema: IconSchema,
  key: IconKey,
  webhook: IconWebhook,
  bolt: IconBolt,
  activity: IconActivity,
  table: IconTable,
  // The ones the schema editor offers for a model.
  "file-text": IconFileText,
  home: IconHome,
  "map-pin": IconMapPin,
  calendar: IconCalendar,
  cash: IconCash,
  tag: IconTag,
  truck: IconTruck,
  star: IconStar,
  folder: IconFolder,
  box: IconBox,
};

export function iconFor(name: string | null | undefined): Icon {
  return (name && icons[name]) || IconTable;
}

/** What the model dialog lets you pick from: a name the sidebar can draw. */
export const modelIcons = [
  "table",
  "building",
  "file-text",
  "home",
  "map-pin",
  "calendar",
  "cash",
  "tag",
  "truck",
  "star",
  "folder",
  "box",
  "briefcase",
  "users",
];

/**
 * A glyph per field type, so a row in the schema editor says what kind of
 * value it holds before the word does.
 */
const fieldTypeIcons: Record<string, Icon> = {
  text: IconLetterCase,
  textarea: IconAlignLeft,
  number: IconHash,
  boolean: IconToggleLeft,
  date: IconCalendar,
  datetime: IconCalendarTime,
  email: IconMail,
  phone: IconPhone,
  url: IconLink,
  select: IconCircleCaretDown,
  multiselect: IconTags,
  relation: IconArrowsJoin2,
  user: IconUser,
};

export function iconForFieldType(type: string): Icon {
  return fieldTypeIcons[type] ?? IconLetterCase;
}
