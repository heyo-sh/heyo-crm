import type { PanelModel } from "@heyo-sh/heyo-crm/types";
import { useEffect } from "react";

import { Shell } from "./components/shell";
import { clientViews, clientsModel, modelBySlug } from "./lib/models";
import { usePanel } from "./lib/panel";
import { useRouter } from "./lib/router";
import { Dashboard } from "./screens/dashboard";
import { ImportDetail, ImportNew } from "./screens/imports";
import { NotFound } from "./screens/not-found";
import { ModelEdit } from "./screens/model-edit";
import { RecordEdit } from "./screens/record-edit";
import { RecordsList } from "./screens/records-list";
import { BatchDetail } from "./screens/allocation";
import { Settings, settingsTabKeys } from "./screens/settings";

/**
 * Which screen, from the path.
 *
 * A switch rather than a route table: there are a dozen screens, the matching
 * is two segments deep, and a table would be indirection over something
 * you can read in one pass. Unknown paths answer in the panel rather than
 * in the browser — the handler already served the shell for them (the SPA
 * fallback), so a 404 here is about the panel's own routes, not about the
 * mount.
 *
 * `/clients` is the built-in model; `/clients/to-contact` and
 * `/clients/registered` are its saved views; `/clients/import` is a CSV
 * into it (and `/clients/import/<id>` that import); anything else under it
 * is a record. `/m/<slug>` is every other model, with the same `import`
 * and `new` underneath. Which of these a role may open is not decided
 * here: the engine answers a salesperson's request for a colleague's
 * client with 404, and the screen shows that sentence.
 */
export function App() {
  const { path, navigate } = useRouter();
  const { config, can } = usePanel();
  const [, section, second, third, fourth] = path.split("/");

  // `/settings` is the group, not a screen: it opens on its first tab.
  const redirect = section === "settings" && !second ? "/settings/team" : null;
  useEffect(() => {
    if (redirect) navigate(redirect, { replace: true });
  }, [redirect, navigate]);

  return <Shell>{redirect ? null : screen()}</Shell>;

  function screen() {
    if (!section) return <Dashboard />;

    if (section === "clients") {
      const model = clientsModel(config);
      if (!model) return <NotFound what="clients" />;
      // Keyed by the model only: the table's filters are its address, so
      // `/clients?owner=…` from Home and a plain `/clients` from the
      // sidebar differ by what the URL says, not by a remount.
      if (!second) return <RecordsList key={model.slug} model={model} />;
      if (second === "import") return importScreen(model, third);
      if (second in clientViews) return <RecordsList key={second} model={model} view={second} />;
      return <RecordEdit key={second} model={model} id={second === "new" ? null : second} />;
    }

    if (section === "m") {
      const model = modelBySlug(config, second);
      if (!model || model.system) return <NotFound what={`model "${second ?? ""}"`} />;
      if (!third) return <RecordsList key={model.slug} model={model} />;
      if (third === "import") return importScreen(model, fourth);
      return <RecordEdit key={third} model={model} id={third === "new" ? null : third} />;
    }

    // The administrator's places. The sidebar never listed them for a
    // salesperson, and a typed address gets the same answer as a path that
    // does not exist: the engine would refuse every request the screen
    // makes, and a screen of buttons that all fail is not a screen. The
    // permissions are the ones the API checks for the same resources.
    const administrative: Record<string, string> = {
      allocations: "allocations:read",
      settings: "users:read",
    };
    const needed = administrative[section];
    if (needed && !can(needed)) return <NotFound what={path} />;

    // One allocation batch, as the clients table filtered to what it
    // moved. Reached from the activity on Home.
    if (section === "allocations") {
      if (second) return <BatchDetail key={second} id={second} />;
      return <NotFound what={path} />;
    }
    if (section === "settings") {
      if (!second) return null;
      // `/settings/models/<id>` is the one settings screen with a record of
      // its own: the schema editor for one model.
      if (second === "models" && third) return <ModelEdit key={third} id={third} />;
      if (settingsTabKeys.includes(second)) return <Settings tab={second} />;
      return <NotFound what={path} />;
    }

    return <NotFound what={path} />;
  }

  /** A CSV into this model: the upload, or one import by id. Administrators only. */
  function importScreen(model: PanelModel, id: string | undefined) {
    if (!id) {
      if (!can("imports:create")) return <NotFound what={path} />;
      return <ImportNew key={model.slug} model={model} />;
    }
    if (!can("imports:read")) return <NotFound what={path} />;
    return <ImportDetail key={id} id={id} />;
  }
}
