import { Button, Empty } from "@heyo-sh/heyo-ui";
import { IconCompass } from "@tabler/icons-react";

import { Page, PageBar, PageBody } from "../components/page";
import { usePanel } from "../lib/panel";
import { Link } from "../lib/router";

export function NotFound({ what }: { what: string }) {
  const { config } = usePanel();
  return (
    <Page>
      <PageBar crumbs={[{ label: config.title, to: "/" }, { label: "Not found" }]} />
      <PageBody>
        <Empty
          icon={IconCompass}
          title="Nothing here"
          description={`The panel has no screen for ${what}.`}
          action={
            <Button variant="primary" nativeButton={false} render={<Link to="/" />}>
              Back home
            </Button>
          }
          hint="The sidebar is generated from your role, so it only lists what exists."
        />
      </PageBody>
    </Page>
  );
}
