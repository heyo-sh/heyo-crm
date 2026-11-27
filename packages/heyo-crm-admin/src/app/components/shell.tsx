import type { PanelNavItem } from "@heyo-sh/heyo-crm/types";
import {
  Avatar,
  Badge,
  Command,
  Dropdown,
  Sidebar,
  cn,
  controlSizeVariants,
  controlTriggerBase,
  useSidebar,
} from "@heyo-sh/heyo-ui";
import {
  IconDatabase,
  IconHome,
  IconLogout,
  IconMoon,
  IconSearch,
  IconSettings,
  IconSun,
} from "@tabler/icons-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";

import { iconFor } from "../lib/icons";
import { dataModels, panelPath } from "../lib/models";
import { usePanel } from "../lib/panel";
import { Link, useRouter } from "../lib/router";
import { ChangePasswordDialog } from "./change-password";
import { CommandPalette } from "./command-palette";
import { HeyoLogo } from "./logo";

/**
 * The frame: who you are, what there is, and the way into all of it.
 *
 * `Sidebar` is heyo-ui's, which buys three things this panel would otherwise
 * have had to write: ⌘B collapses it to a rail of icons, it turns into an
 * overlay drawer below 768px, and it shares the page background with a
 * single hairline between — a sidebar that is lighter than the page reads
 * as a floating panel, which is the busyness the design avoids.
 *
 * The construction is the Heyo CMS shell's, and so is the shape of the
 * navigation: **Home** first, the places a role works in, then **Data** —
 * every model, Clients first, folded into one tree with a count, the way
 * the CMS folds its collections into Content — and **Settings** as a
 * single row whose screen carries its own tabs. A model's table is where
 * its records are browsed, created and imported; there is no separate
 * place for imports. The places arrive from `GET /panel` per role, so a
 * salesperson's sidebar never contained the administrative items in the
 * first place.
 *
 * Three things are deliberately **not** here, as in the CMS. There is no
 * collapse button — the page bar has one at the trail's level, and two
 * triggers for one piece of state is one too many. There is no
 * installation name beside the mark: the trail already opens with it, and
 * a sidebar header is not where you learn which CRM you are in. And the
 * search is not an input, because there is nothing to type into here — it
 * is a button shaped like one, opening the palette that does the searching.
 */
export function Shell({ children }: { children: ReactNode }) {
  const { config, session, signOut, theme, toggleTheme } = usePanel();
  const { path } = useRouter();
  const [searching, setSearching] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  // Stable, so the palette does not rebuild its rows on every render.
  const changePassword = useCallback(() => setChangingPassword(true), []);

  const name = session.user?.name ?? session.user?.email ?? session.actor?.id ?? "Account";
  const email = session.user?.email ?? null;
  const role = session.actor?.role ?? null;

  // Every model in one tree, so a deployment with twelve of them reads as
  // "Data 12", not as twelve rows between Home and Settings. A model whose
  // table is already one of the role's places (a salesperson's "My
  // clients") is not listed twice.
  const models = dataModels(config);
  const settings = config.navigation.find((item) => item.key === "settings");
  const places = config.navigation.filter((item) => item !== settings);
  const [dataOpen, setDataOpen] = useState(true);

  return (
    <Sidebar.Provider>
      <CloseDrawerOnNavigation path={path} />
      <Sidebar collapsible="icon">
        <Sidebar.Header className="gap-0 p-0">
          {/*
           * `h-12`, which is `PageBar`'s height, and the hairline under it
           * is the bar's own rule carried across the seam: the mark and the
           * trail sit on one line, and the navigation starts where the page
           * content starts. The row is padded like a menu row (`px-2.5`),
           * so the mark shares the vertical axis of every icon underneath.
           */}
          <div className="flex h-12 shrink-0 items-center border-b border-heyo-hairline px-2.5">
            <Link
              to="/"
              aria-label={config.title}
              title={config.title}
              className="flex h-8 items-center rounded-md heyo-focus"
            >
              <HeyoLogo className="h-6 w-auto shrink-0 text-heyo-strong" />
            </Link>
          </div>

          <div className="flex flex-col gap-2 p-2">
            <SidebarSearch onOpen={() => setSearching(true)} />
          </div>
        </Sidebar.Header>

        <Sidebar.Content>
          <Sidebar.Group>
            <Sidebar.Menu>
              <Sidebar.MenuButton icon={IconHome} active={path === "/"} render={<Link to="/" />}>
                Home
              </Sidebar.MenuButton>
              {places.map((item) => (
                <NavButton key={item.key} item={item} active={isActive(path, item, places)} />
              ))}
            </Sidebar.Menu>
          </Sidebar.Group>

          {models.length > 0 ? (
            <Sidebar.Group>
              <Sidebar.Menu>
                <Sidebar.MenuItem>
                  <Sidebar.Collapsible open={dataOpen} onOpenChange={setDataOpen}>
                    <Sidebar.CollapsibleTrigger
                      render={
                        <Sidebar.MenuButton unwrapped icon={IconDatabase}>
                          Data
                          <Sidebar.MenuBadge>{models.length}</Sidebar.MenuBadge>
                          <Sidebar.MenuChevron />
                        </Sidebar.MenuButton>
                      }
                    />
                    <Sidebar.CollapsibleContent>
                      <Sidebar.MenuSub>
                        {models.map((model) => (
                          <Sidebar.MenuSubButton
                            key={model.id}
                            active={
                              path === panelPath(model) || path.startsWith(`${panelPath(model)}/`)
                            }
                            render={<Link to={panelPath(model)} />}
                          >
                            {model.plural}
                          </Sidebar.MenuSubButton>
                        ))}
                      </Sidebar.MenuSub>
                    </Sidebar.CollapsibleContent>
                  </Sidebar.Collapsible>
                </Sidebar.MenuItem>
              </Sidebar.Menu>
            </Sidebar.Group>
          ) : null}

          {/* One row, as in the CMS: the screen behind it has the tabs. */}
          {settings ? (
            <Sidebar.Group>
              <Sidebar.Menu>
                <Sidebar.MenuButton
                  icon={IconSettings}
                  active={isActive(path, settings)}
                  render={<Link to={settings.path} />}
                >
                  {settings.label}
                </Sidebar.MenuButton>
              </Sidebar.Menu>
            </Sidebar.Group>
          ) : null}
        </Sidebar.Content>

        <Sidebar.Footer>
          <Sidebar.Menu>
            <Sidebar.MenuItem>
              <Dropdown>
                {/*
                 * Not `Sidebar.MenuButton`: its icon slot is a 16px box and
                 * an avatar passed there comes out shrunk and off the text's
                 * centre line. The row is twelve lines of its own instead,
                 * with the avatar on the same vertical axis as every icon
                 * above it: `px-1.5` + half of 24px is the `px-2.5` + half
                 * of 16px the navigation rows use.
                 */}
                <Dropdown.Trigger
                  render={
                    <button
                      type="button"
                      aria-label="Account"
                      className={cn(
                        "flex h-10 w-full min-w-0 cursor-pointer items-center gap-2.5",
                        "rounded-lg px-1.5 text-left heyo-focus",
                        "transition-colors duration-100 ease-heyo hover:bg-heyo-tint",
                        "group-data-[state=collapsed]/sidebar:justify-center",
                        "group-data-[state=collapsed]/sidebar:px-0",
                      )}
                    >
                      <Avatar name={name} size="sm" className="shrink-0" />
                      <span className="flex min-w-0 flex-1 flex-col group-data-[state=collapsed]/sidebar:hidden">
                        <span className="truncate text-sm text-heyo-strong">{name}</span>
                        {email && email !== name ? (
                          <span className="truncate text-xs text-heyo-subtle">{email}</span>
                        ) : null}
                      </span>
                    </button>
                  }
                />
                {/*
                 * The CMS's menu, row for row and at its width: who you are,
                 * the theme, Settings, sign out. Changing your password is
                 * a ⌘K row ("Change password"), not a fifth entry here.
                 */}
                <Dropdown.Content side="top" align="start" className="w-60">
                  {/*
                   * One line, always: who is signed in on the left, the
                   * role on the right, both centred on the same baseline.
                   * A long address truncates rather than wrapping the role
                   * onto a second row — a header that changes height with
                   * the length of an email moves the menu under the cursor.
                   */}
                  <div className="flex min-w-0 items-center gap-2 px-2 py-1.5">
                    <span
                      title={email ?? name}
                      className="min-w-0 flex-1 truncate text-xs text-heyo-subtle"
                    >
                      {email ?? name}
                    </span>
                    {role ? (
                      <Badge variant="outline" size="sm" className="shrink-0">
                        {role}
                      </Badge>
                    ) : null}
                  </div>
                  <Dropdown.Separator />
                  <Dropdown.Item icon={theme === "dark" ? IconSun : IconMoon} onClick={toggleTheme}>
                    {theme === "dark" ? "Light mode" : "Dark mode"}
                  </Dropdown.Item>
                  {settings ? (
                    <Dropdown.Item icon={IconSettings} render={<Link to={settings.path} />}>
                      {settings.label}
                    </Dropdown.Item>
                  ) : null}
                  <Dropdown.Separator />
                  <Dropdown.Item destructive icon={IconLogout} onClick={() => void signOut()}>
                    Sign out
                  </Dropdown.Item>
                </Dropdown.Content>
              </Dropdown>
            </Sidebar.MenuItem>
          </Sidebar.Menu>
        </Sidebar.Footer>

        {/* No `Sidebar.Rail` either: the seam is a third way to collapse the
            thing, and one — the trigger in the page bar — is enough. */}
      </Sidebar>

      <Sidebar.Inset
        className={cn(
          "h-svh min-w-0 overflow-hidden",
          // The gutter opens at the drawer's pace and on its easing, so the
          // page moves *with* the drawer rather than snapping aside a frame
          // before it arrives — the same clock the sidebar folds on.
          "transition-[margin,padding] duration-(--heyo-sidebar-duration) ease-heyo",
          "motion-reduce:transition-none",
        )}
      >
        {children}
      </Sidebar.Inset>

      {/* Everybody, not only administrators: a salesperson has no
          Settings, and changes their own password from ⌘K. */}
      <CommandPalette
        open={searching}
        onOpenChange={setSearching}
        {...(session.user ? { onChangePassword: changePassword } : {})}
      />
      <ChangePasswordDialog open={changingPassword} onOpenChange={setChangingPassword} />
    </Sidebar.Provider>
  );
}

/**
 * The search affordance, which is heyo-ui's field chrome around a button.
 *
 * A read-only input would be the wrong element twice: a text field is
 * always treated as keyboard-focused, so returning focus to it after the
 * palette closes parks a focus ring on a control that was only clicked,
 * and there is no query here to hold anyway. `Command.Shortcut` spells the
 * chord for the platform — ⌘K on a Mac, Ctrl K everywhere else — pinned to
 * the right edge where every shortcut hint in the system sits.
 */
function SidebarSearch({ onOpen }: { onOpen: () => void }) {
  return (
    <>
      <button
        type="button"
        onClick={onOpen}
        className={cn(
          controlTriggerBase,
          controlSizeVariants({ size: "base" }),
          // `text-sm`, not the control's own 14px: this row lives among
          // the 13px navigation rows, not among the forms.
          "flex w-full cursor-pointer items-center gap-2 text-left text-sm text-heyo-subtle",
          "hover:bg-heyo-control-hover hover:text-heyo-default",
          "group-data-[state=collapsed]/sidebar:hidden",
        )}
      >
        <IconSearch className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">Search</span>
        <Command.Shortcut keys="mod+k" className="ml-auto shrink-0" />
      </button>

      {/* The rail has 3.25rem to work with, which is the icon and nothing
          else. Keep the entry point available after the sidebar collapses. */}
      <Sidebar.MenuButton
        unwrapped
        icon={IconSearch}
        aria-label="Search"
        onClick={onOpen}
        className={cn("hidden text-heyo-subtle", "group-data-[state=collapsed]/sidebar:flex")}
      />
    </>
  );
}

/**
 * Below 768px the sidebar is a drawer over the page, and choosing a place
 * in it is the end of the errand: the drawer closes behind the navigation
 * rather than staying open over the screen that was just asked for. On a
 * desktop width this has nothing to do.
 */
function CloseDrawerOnNavigation({ path }: { path: string }) {
  const { isMobile, openMobile, setOpenMobile } = useSidebar();
  useEffect(() => {
    if (isMobile && openMobile) setOpenMobile(false);
    // Only the path: a drawer opened on the current screen stays open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);
  return null;
}

function NavButton({ item, active }: { item: PanelNavItem; active: boolean }) {
  return (
    <Sidebar.MenuButton icon={iconFor(item.icon)} active={active} render={<Link to={item.path} />}>
      {item.label}
    </Sidebar.MenuButton>
  );
}

/**
 * Active when the path is the item's or below it — unless a sibling claims
 * a longer prefix, so `/clients/to-contact` lights "To contact" and not
 * "My clients".
 */
function isActive(path: string, item: PanelNavItem, siblings: PanelNavItem[] = []): boolean {
  const under = (target: string) => path === target || path.startsWith(`${target}/`);
  if (path === item.path) return true;
  if (!path.startsWith(`${item.path}/`)) return false;
  return !siblings.some(
    (sibling) =>
      sibling.path !== item.path && sibling.path.startsWith(`${item.path}/`) && under(sibling.path),
  );
}
