import type { ActivityEntry, CrmUser } from "@heyo-sh/heyo-crm/types";
import { Text, Tooltip, cn } from "@heyo-sh/heyo-ui";
import { IconChevronRight } from "@tabler/icons-react";

import { activityActor, describeActivity, type ActivityLine } from "../lib/activity";
import { formatDateTime, formatRelative } from "../lib/format";
import { usePanel } from "../lib/panel";
import { Link } from "../lib/router";

/**
 * The trail as a list, the way the CMS dashboard draws its recent
 * activity: a glyph, what happened, who and when. A line about something
 * that can be opened — an allocation, an import, a model — is a
 * link to it.
 */
export function ActivityFeed({ entries, team }: { entries: ActivityEntry[]; team: CrmUser[] }) {
  const { config, session } = usePanel();
  const person = (id: unknown): string | null => {
    if (typeof id !== "string") return null;
    if (id === session.user?.id) return "you";
    const user = team.find((entry) => entry.id === id);
    return user ? (user.name ?? user.email) : null;
  };

  return (
    <ul className="m-0 flex list-none flex-col p-0">
      {entries.map((entry) => {
        const line = describeActivity(entry, { config, person });
        return (
          <li key={entry.id} className="not-last:border-b not-last:border-heyo-hairline">
            {line.to ? (
              <Link
                to={line.to}
                className="group/line flex items-center gap-3 px-3 py-2.5 text-inherit no-underline transition-colors duration-100 ease-heyo hover:bg-heyo-tint heyo-focus"
              >
                <Row entry={entry} line={line} />
                <IconChevronRight className="size-3.5 shrink-0 text-heyo-inactive transition-colors group-hover/line:text-heyo-subtle" />
              </Link>
            ) : (
              <div className="flex items-center gap-3 px-3 py-2.5">
                <Row entry={entry} line={line} />
                <span className="size-3.5 shrink-0" />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const toneClass: Record<ActivityLine["tone"], string> = {
  neutral: "text-heyo-subtle",
  info: "text-heyo-info",
  success: "text-heyo-success",
  warning: "text-heyo-warning",
  danger: "text-heyo-danger",
};

function Row({ entry, line }: { entry: ActivityEntry; line: ActivityLine }) {
  const Icon = line.icon;
  return (
    <>
      <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-heyo-fill">
        <Icon className={cn("size-3.5", toneClass[line.tone])} />
      </span>
      <div className="min-w-0 flex-1">
        <Text size="sm" as="span" truncate className="block">
          {line.title}
        </Text>
        {line.detail ? (
          <Text size="xs" tone="subtle" truncate className="block">
            {line.detail}
          </Text>
        ) : null}
      </div>
      <Tooltip content={formatDateTime(entry.createdAt)}>
        <Text size="xs" tone="subtle" as="span" className="shrink-0 whitespace-nowrap">
          {activityActor(entry)} · {formatRelative(entry.createdAt)}
        </Text>
      </Tooltip>
    </>
  );
}
