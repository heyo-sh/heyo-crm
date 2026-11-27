import { Button, Tabs } from "@heyo-sh/heyo-ui";
import { IconPlus, IconUserPlus } from "@tabler/icons-react";
import { useState } from "react";

import { usePanel } from "../../lib/panel";
import { useRouter } from "../../lib/router";
import { Page, PageBar, PageBody, PageStrip } from "../../components/page";
import { ActivityTab } from "./activity";
import { ApiKeys } from "./api-keys";
import { EventsTab } from "./events";
import { Models } from "./models";
import { Team } from "./team";
import { Webhooks } from "./webhooks";

/** The tabs, in strip order; `app.tsx` routes `/settings/<key>` by this. */
export const settingsTabKeys = ["team", "models", "api", "events", "webhooks", "activity"];

const fallbackLabels: Record<string, string> = {
  team: "Team",
  models: "Models",
  api: "API keys",
  events: "Events",
  webhooks: "Webhooks",
  activity: "Activity",
};

/**
 * Everything that is not a client — one row in the sidebar, as in the CMS.
 *
 * Team, the models, API keys, the SaaS's events, webhooks and the
 * activity trail, each one a thin front end for endpoints the API answers.
 * The tabs are the children of the Settings entry in `GET /panel`, so the
 * strip and the ⌘K palette read one list. The construction is the Heyo CMS
 * settings screen's, tab for tab.
 *
 * Two things are owned here rather than by the tabs. **The primary
 * action** — invite, issue a key, subscribe a receiver — lives in the
 * navigation row beside the trail, because a button that creates the thing
 * a screen lists is a property of the screen, not a row inside its
 * content; each tab is handed the open state and draws its own dialog.
 */
export function Settings({ tab }: { tab: string }) {
  const { navigate } = useRouter();
  const { config } = usePanel();
  const [creating, setCreating] = useState(false);

  const declared = config.navigation.find((item) => item.key === "settings")?.children ?? [];
  const tabs = settingsTabKeys
    .filter((key) => key !== "api" || config.auth.apiKeys)
    .map((key) => ({
      value: key,
      label: declared.find((item) => item.key === key)?.label ?? fallbackLabels[key] ?? key,
    }));

  // The webhooks button is offered only where a secret can be stored:
  // without ENCRYPTION_KEY the tab says what to set instead of opening a
  // dialog that fails on Subscribe.
  const action =
    tab === "team"
      ? { label: "Invite", icon: IconUserPlus }
      : tab === "models"
        ? { label: "New model", icon: IconPlus }
        : tab === "api"
          ? { label: "New API key", icon: IconPlus }
          : tab === "webhooks" && config.webhooks.enabled
            ? { label: "Subscribe receiver", icon: IconPlus }
            : null;

  return (
    <Page>
      {/* The trail says "Settings" and stops there on every tab: the strip
          below it is already the answer to "which one", and a crumb
          repeating the selected segment two centimetres above it is the
          same fact twice. */}
      <PageBar
        crumbs={[{ label: "Settings" }]}
        actions={
          action ? (
            <Button
              size="sm"
              variant="primary"
              icon={action.icon}
              onClick={() => setCreating(true)}
            >
              {action.label}
            </Button>
          ) : null
        }
      />

      <Tabs
        variant="segmented"
        value={tab}
        onValueChange={(value) => {
          // The bar's button belongs to the tab under it, so its dialog
          // cannot outlive the move to another one.
          setCreating(false);
          navigate(`/settings/${String(value)}`);
        }}
        className="min-h-0 flex-1 gap-0"
      >
        {/* A second bar rather than a row of tabs floating in the content:
            same height and the same hairline as the trail above it, so the
            two read as one piece of chrome. */}
        <PageStrip>
          <Tabs.List items={tabs} />
        </PageStrip>

        <Tabs.Panel value={tab} className="flex min-h-0 flex-1 flex-col">
          <PageBody>
            {tab === "team" ? <Team creating={creating} onCreating={setCreating} /> : null}
            {tab === "models" ? <Models creating={creating} onCreating={setCreating} /> : null}
            {tab === "api" ? <ApiKeys creating={creating} onCreating={setCreating} /> : null}
            {tab === "events" ? <EventsTab /> : null}
            {tab === "webhooks" ? <Webhooks creating={creating} onCreating={setCreating} /> : null}
            {tab === "activity" ? <ActivityTab /> : null}
          </PageBody>
        </Tabs.Panel>
      </Tabs>
    </Page>
  );
}
