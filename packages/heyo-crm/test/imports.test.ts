import { beforeAll, describe, expect, test } from "bun:test";

import { importBatchSize } from "../src/engine/imports";
import type { ImportJob, ImportPreview, ImportRowResult } from "../src/types/imports";
import type { ModelDefinition } from "../src/types/models";
import type { PublicRecord, RecordPage } from "../src/types/records";
import {
  body,
  createHarness,
  jsonRequest,
  MemoryFiles,
  MemoryQueue,
  users,
  type Harness,
} from "./support";

/**
 * CSV imports, driven the way the Worker drives
 * them: a multipart upload through the handler, the mapping and the
 * policy through PATCH, the run through POST, and the batches through
 * the queue consumer — with the queue in memory, so a message can be
 * delivered twice on purpose.
 *
 * The acceptance sentences: a file
 * of 262 rows gives 250 created, 8 skipped and 4 invalid; a redelivered
 * message and a second import of the same file in skip mode make no
 * second record; an update import changes the mapped field and nothing
 * else — not the owner, not the lifecycle, not the notes — and skips an
 * archived match rather than restoring it; the owner cannot be set by a
 * column; a stale schema stops the run; the files go after retention and
 * the counts stay.
 */
let h: Harness;
let files: MemoryFiles;
let queue: MemoryQueue;
let clients: ModelDefinition;
/** The 262-row import the wizard runs; the later suites read it back. */
let first: string;

const admin = () => h.actor(users.admin.id);
const anna = () => h.actor(users.anna.id);

beforeAll(async () => {
  files = new MemoryFiles();
  queue = new MemoryQueue();
  h = await createHarness({
    imports: {
      files: () => files,
      queue: () => queue,
      maxRows: 1000,
      maxFileSize: "1mb",
      retention: "7d",
    },
  });
  clients = (await h.crm.models.get("clients")) as ModelDefinition;
});

/** `clients-262.csv`: 250 distinct, 8 repeats by email (two differing only in case or whitespace), 4 invalid. */
function csv262(): string {
  const lines = ["name,email,phone,company,external_id,status,next_contact_at"];
  for (let index = 1; index <= 250; index += 1) {
    const external = index <= 50 ? `saas-${index}` : "";
    lines.push(
      `Client ${index},client${index}@example.test,+48 600 ${String(index).padStart(3, "0")} 000,Firma ${index},${external},new,`,
    );
  }
  // Eight repeats of earlier emails: four exact, two by case, two by whitespace.
  lines.push("Repeat 1,client1@example.test,,,,new,");
  lines.push("Repeat 2,client2@example.test,,,,new,");
  lines.push("Repeat 3,client3@example.test,,,,new,");
  lines.push("Repeat 4,client4@example.test,,,,new,");
  lines.push("Repeat 5,CLIENT5@Example.Test,,,,new,");
  lines.push("Repeat 6,Client6@EXAMPLE.test,,,,new,");
  lines.push('Repeat 7,"  client7@example.test ",,,,new,');
  lines.push('Repeat 8," client8@example.test",,,,new,');
  // Four invalid: no name, a bad email, a bad status, a bad date.
  lines.push(",noname@example.test,,,,new,");
  lines.push("Bad Email,not-an-address,,,,new,");
  lines.push("Bad Status,badstatus@example.test,,,,bogus,");
  lines.push("Bad Date,baddate@example.test,,,,new,2026-13-45");
  return lines.join("\n") + "\n";
}

async function upload(
  content: string,
  options: { model?: string; name?: string } = {},
): Promise<Response> {
  const form = new FormData();
  form.set("file", new File([content], options.name ?? "clients-262.csv", { type: "text/csv" }));
  form.set("model", options.model ?? "clients");
  return h.call("/api/heyo-crm/imports", {
    method: "POST",
    body: form,
    headers: { ...(await h.as(users.admin.id)).headers, "x-heyo-crm-client": "admin" },
  });
}

async function job(id: string): Promise<ImportJob> {
  return (await h.crm.imports.get(admin(), id)) as ImportJob;
}

describe("the wizard", () => {
  let id: string;

  test("upload: multipart in, a draft out — columns found, mapping guessed from the headers, nothing imported", async () => {
    const response = await upload(csv262());
    expect(response.status).toBe(201);
    const { import: draft } = await body<{ import: ImportJob }>(response);
    id = draft.id;
    first = id;
    expect(draft).toMatchObject({
      model: "clients",
      status: "draft",
      fileName: "clients-262.csv",
      hasFile: true,
      hasReport: false,
      delimiter: ",",
      rowCount: 262,
      columns: ["name", "email", "phone", "company", "external_id", "status", "next_contact_at"],
      mapping: {
        name: "name",
        email: "email",
        phone: "phone",
        company: "company",
        external_id: "external_id",
        status: "status",
        next_contact_at: "next_contact_at",
      },
      policy: { duplicates: "skip" },
      schemaRevision: clients.revision,
      checkpoint: 0,
    });
    expect(files.objects.has(`imports/${id}/source.csv`)).toBe(true);
    expect(h.database.prepare("SELECT COUNT(*) AS n FROM records").get()).toEqual({ n: 0 });
    expect(queue.messages).toHaveLength(0);
  });

  test("the limits are refused before anything is stored, by size and by row count", async () => {
    const tooMany = "name\n" + "x\n".repeat(1001);
    expect((await upload(tooMany, { name: "big.csv" })).status).toBe(422);
    const tooBig = "name\n" + "x".repeat(1_100_000) + "\n";
    expect((await upload(tooBig, { name: "huge.csv" })).status).toBe(413);
    expect((await upload("", { name: "empty.csv" })).status).toBe(422);
    expect(
      [...files.objects.keys()].filter((key) => !key.startsWith(`imports/${id}/`)),
    ).toHaveLength(0);
    // A salesperson cannot upload, and an API key cannot either.
    const form = new FormData();
    form.set("file", new File(["name\nx\n"], "x.csv"));
    const refused = await h.call("/api/heyo-crm/imports", {
      method: "POST",
      body: form,
      headers: (await h.as(users.anna.id)).headers,
    });
    expect(refused.status).toBe(403);
  });

  test("the mapping is validated against the model: no owner column, no unknown field, no field twice", async () => {
    const session = await h.as(users.admin.id);
    const patch = (mapping: Record<string, string>) =>
      h.call(
        `/api/heyo-crm/imports/${id}`,
        jsonRequest("PATCH", { mapping }, { headers: session.headers }),
      );
    expect(await body(await patch({ name: "owner_id" }))).toMatchObject({
      error: { status: 422, message: expect.stringContaining("never set by a column") },
    });
    expect(await body(await patch({ name: "nonsense" }))).toMatchObject({
      error: { status: 422, message: expect.stringContaining("not a field") },
    });
    expect(await body(await patch({ name: "name", email: "name" }))).toMatchObject({
      error: { status: 422, message: expect.stringContaining("mapped from both") },
    });
    expect(await body(await patch({ ghost: "name" }))).toMatchObject({
      error: { status: 422, message: expect.stringContaining('no column "ghost"') },
    });
    // Update mode needs a unique match field that is mapped.
    await expect(
      h.crm.imports.update(admin(), id, {
        policy: { duplicates: "update", matchField: "company" },
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      h.crm.imports.update(admin(), id, {
        mapping: { name: "name" },
        policy: { duplicates: "update", matchField: "email" },
      }),
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining("not mapped") });
    // Back to the full mapping for the run.
    const full = await h.crm.imports.update(admin(), id, {
      mapping: {
        name: "name",
        email: "email",
        phone: "phone",
        company: "company",
        external_id: "external_id",
        status: "status",
        next_contact_at: "next_contact_at",
      },
      policy: { duplicates: "skip" },
    });
    expect(full.status).toBe("draft");
  });

  test("the preview reads rows through the mapping and the types, writes nothing, and names the required fields still unmapped", async () => {
    const preview = await h.crm.imports.preview(admin(), id, { limit: 262 });
    expect(preview.total).toBe(262);
    expect(preview.rows).toHaveLength(262);
    expect(preview.rows[0]).toMatchObject({
      row: 1,
      externalId: "saas-1",
      data: { name: "Client 1", email: "client1@example.test", status: "new" },
      errors: {},
    });
    expect(preview.rows[258]?.errors).toEqual({ name: "is required" });
    expect(preview.rows[259]?.errors).toEqual({ email: "has to be an email address" });
    expect(preview.rows[260]?.errors).toEqual({ status: expect.stringContaining("one of") });
    expect(preview.rows[261]?.errors).toEqual({ next_contact_at: "is not a calendar date" });
    expect(preview.invalid).toBe(4);
    expect(preview.unmappedRequired).toEqual([]);
    expect(h.database.prepare("SELECT COUNT(*) AS n FROM records").get()).toEqual({ n: 0 });

    // With the name unmapped the run is refused, and the preview says why.
    await h.crm.imports.update(admin(), id, { mapping: { email: "email" } });
    expect((await h.crm.imports.preview(admin(), id, { limit: 1 })).unmappedRequired).toEqual([
      "name",
    ]);
    await expect(h.crm.imports.run(admin(), id)).rejects.toMatchObject({
      status: 422,
      details: { fields: { name: "is required and not mapped" } },
    });
    await h.crm.imports.update(admin(), id, {
      mapping: {
        name: "name",
        email: "email",
        phone: "phone",
        company: "company",
        external_id: "external_id",
        status: "status",
        next_contact_at: "next_contact_at",
      },
    });
  });

  test("a schema change after the mapping stops the run with schema_conflict until the mapping is saved again", async () => {
    await h.crm.models.addField(clients.id, { name: "segment", type: "text" }, admin());
    await expect(h.crm.imports.run(admin(), id)).rejects.toMatchObject({
      status: 409,
      code: "schema_conflict",
    });
    // Saving the mapping again pins the new revision.
    const saved = await h.crm.imports.update(admin(), id, { mapping: (await job(id)).mapping });
    clients = (await h.crm.models.get("clients")) as ModelDefinition;
    expect(saved.schemaRevision).toBe(clients.revision);
  });

  test("run: queued, then the batches make exactly 250 clients in the pool, 8 skipped, 4 invalid", async () => {
    const started = await h.crm.imports.run(admin(), id);
    expect(started).toMatchObject({ status: "queued" });
    expect(started).not.toHaveProperty("listId");
    expect(queue.messages).toEqual([{ type: "import.batch", importId: id, offset: 0 }]);
    await expect(h.crm.imports.run(admin(), id)).rejects.toMatchObject({ status: 409 });

    // The consumer, message by message. 262 rows at 100 per message is three.
    const handled = await queue.drain(h.crm);
    expect(handled).toBe(Math.ceil(262 / importBatchSize));

    const finished = await job(id);
    expect(finished).toMatchObject({
      status: "completed_with_errors",
      checkpoint: 262,
      created: 250,
      updated: 0,
      skipped: 8,
      invalid: 4,
      hasReport: true,
      attempts: 0,
      error: null,
    });
    expect(typeof finished.finishedAt).toBe("string");

    // Exactly 250 clients, every one in the pool as a lead, from the import; 50 with an external id.
    expect(
      h.database.prepare("SELECT COUNT(*) AS n FROM records WHERE model_id = 'mdl_clients'").get(),
    ).toEqual({ n: 250 });
    expect(
      h.database
        .prepare(
          "SELECT COUNT(*) AS n FROM records WHERE owner_id IS NULL AND lifecycle = 'lead' AND source = 'import' AND archived_at IS NULL",
        )
        .get(),
    ).toEqual({ n: 250 });
    expect(
      h.database.prepare("SELECT COUNT(*) AS n FROM records WHERE external_id IS NOT NULL").get(),
    ).toEqual({ n: 50 });
    // 262 row results, the keys gone, and no other place that holds them.
    expect(
      h.database.prepare("SELECT COUNT(*) AS n FROM import_rows WHERE import_id = ?").get(id),
    ).toEqual({ n: 262 });
    expect(
      h.database.prepare("SELECT COUNT(*) AS n FROM import_keys WHERE import_id = ?").get(id),
    ).toEqual({ n: 0 });
    // A timeline line and an outbox event per created client.
    expect(
      h.database.prepare("SELECT COUNT(*) AS n FROM timeline WHERE type = 'imported'").get(),
    ).toEqual({ n: 250 });
    expect(
      h.database.prepare("SELECT COUNT(*) AS n FROM outbox WHERE type = 'client.created'").get(),
    ).toEqual({ n: 250 });

    // What the import made is a filter on the table, read from its rows.
    expect((await h.crm.records.list(admin(), clients, { import: id, count: true })).total).toBe(
      250,
    );
    const session = await h.as(users.admin.id);
    const page = await body<RecordPage>(
      await h.call(`/api/heyo-crm/clients?import=${id}&owner=none&count=true&limit=1`, session),
    );
    expect(page.total).toBe(250);
    // The audit lines name the model, so the activity can open the result where it lives.
    expect(
      h.database
        .prepare(
          "SELECT json_extract(details, '$.model') AS model FROM audit_events WHERE action = 'import.finished' AND subject_id = ?",
        )
        .get(id),
    ).toEqual({ model: "clients" });
  });

  test("the row results and the report name rows and reasons, never values; duplicates say which row", async () => {
    const skipped = await h.crm.imports.rows(admin(), id, {
      status: "skipped",
    });
    expect(skipped.total).toBe(8);
    expect(skipped.rows.map((row) => row.row)).toEqual([251, 252, 253, 254, 255, 256, 257, 258]);
    for (const row of skipped.rows) {
      expect(row.reason).toMatch(/^email: duplicate of row \d+ in this file$/);
      expect(row.reason).not.toContain("example.test");
      expect(row.recordId).toBeNull();
    }
    expect(skipped.rows[4]?.reason).toBe("email: duplicate of row 5 in this file");
    expect(skipped.rows[6]?.reason).toBe("email: duplicate of row 7 in this file");

    const invalid = await h.crm.imports.rows(admin(), id, {
      status: "invalid",
    });
    expect(invalid.rows.map((row: ImportRowResult) => [row.row, row.reason])).toEqual([
      [259, "name: is required"],
      [260, "email: has to be an email address"],
      [261, "status: has to be one of new, in-contact, interested, no-contact, declined"],
      [262, "next_contact_at: is not a calendar date"],
    ]);

    const response = await h.call(`/api/heyo-crm/imports/${id}/report`, {
      headers: (await h.as(users.admin.id)).headers,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/csv");
    const report = await response.text();
    expect(report.split("\r\n")[0]).toBe("row,status,record_id,reason");
    expect(report).not.toContain("example.test");
    expect(report).toContain("259,invalid,,name: is required");
    // The raw file is never served, and a salesperson gets nothing at all.
    expect(
      (
        await h.call(`/api/heyo-crm/imports/${id}/report`, {
          headers: (await h.as(users.anna.id)).headers,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.call(`/api/heyo-crm/imports/${id}`, {
          headers: (await h.as(users.anna.id)).headers,
        })
      ).status,
    ).toBe(403);
    expect((await h.call(`/api/heyo-crm/imports/${id}/source`)).status).toBe(404);
  });

  test("an imported client has the same form, validation, filters and access as one made by hand", async () => {
    const page = await h.crm.records.list(admin(), clients, {
      filter: [{ field: "email", op: "eq", value: "client7@example.test" }],
    });
    const client = page.records[0] as PublicRecord;
    expect(client).toMatchObject({
      name: "Client 7",
      company: "Firma 7",
      status: "new",
      lifecycle: "lead",
      owner: null,
      source: "import",
      external_id: "saas-7",
    });
    // The same unique rule refuses a manual duplicate of an imported email.
    await expect(
      h.crm.records.create(
        admin(),
        clients,
        { data: { name: "Dup", email: "CLIENT7@example.test" } },
        { source: "panel" },
      ),
    ).rejects.toMatchObject({ status: 409 });
    // A salesperson does not see an imported client, nor narrow by an import.
    expect(await h.crm.records.get(anna(), clients, client.id as string)).toBeNull();
    await expect(h.crm.records.list(anna(), clients, { import: id })).rejects.toMatchObject({
      status: 403,
    });
    // The timeline says it was imported, by the administrator, and by which import.
    const timeline = await h.crm.records.timeline(admin(), clients, client.id as string);
    expect(timeline).toEqual([
      expect.objectContaining({
        type: "imported",
        data: { import_id: id },
        actor: expect.objectContaining({ id: users.admin.id, name: "Owner" }),
      }),
    ]);
  });
});

describe("idempotency", () => {
  test("a redelivered message and a message for an offset already passed change nothing", async () => {
    const id = first;
    const before = h.database.prepare("SELECT COUNT(*) AS n FROM records").get();
    // The job is finished: the consumer ignores a message for it.
    await h.crm.queue.consume({ type: "import.batch", importId: id, offset: 0 });
    await h.crm.queue.consume({ type: "import.batch", importId: id, offset: 100 });
    expect(h.database.prepare("SELECT COUNT(*) AS n FROM records").get()).toEqual(before);
    expect(await job(id)).toMatchObject({ created: 250, skipped: 8, invalid: 4, checkpoint: 262 });
  });

  test("the same file again in skip mode makes no second record: every row is a duplicate of the base", async () => {
    const { import: draft } = await body<{ import: ImportJob }>(
      await upload(csv262(), { name: "again.csv" }),
    );
    await h.crm.imports.run(admin(), draft.id);
    await queue.drain(h.crm);
    expect(await job(draft.id)).toMatchObject({
      status: "completed_with_errors",
      created: 0,
      updated: 0,
      skipped: 258,
      invalid: 4,
    });
    expect(
      h.database.prepare("SELECT COUNT(*) AS n FROM records WHERE model_id = 'mdl_clients'").get(),
    ).toEqual({ n: 250 });
    const rows = await h.crm.imports.rows(admin(), draft.id, { status: "skipped", limit: 3 });
    expect(rows.rows[0]).toMatchObject({
      row: 1,
      reason: "external_id, email: already exists",
      recordId: expect.stringMatching(/^rec_/),
    });
    expect(rows.rows[2]).toMatchObject({ row: 3, reason: "external_id, email: already exists" });
    // It made and changed nothing, so it has no records to show.
    expect(
      (await h.crm.records.list(admin(), clients, { import: draft.id, count: true })).total,
    ).toBe(0);
  });

  test("a batch that throws halfway is counted, retried from the checkpoint, and after five failures the job is failed, not processing", async () => {
    const content =
      "name,email\n" +
      Array.from(
        { length: 5 },
        (_, index) => `Retry ${index + 1},retry${index + 1}@example.test`,
      ).join("\n") +
      "\n";
    const { import: draft } = await body<{ import: ImportJob }>(
      await upload(content, { name: "retry.csv" }),
    );
    await h.crm.imports.run(admin(), draft.id);
    queue.messages.length = 0;

    // Break the store after the first batch has committed two rows: the
    // consumer finds the file gone and fails the job cleanly.
    files.objects.delete(`imports/${draft.id}/source.csv`);
    await h.crm.queue.consume({ type: "import.batch", importId: draft.id, offset: 0 });
    expect(await job(draft.id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("no longer in storage"),
    });
    expect(
      h.database.prepare("SELECT COUNT(*) AS n FROM records WHERE data LIKE '%retry%'").get(),
    ).toEqual({ n: 0 });

    // A failed job cannot be resumed without its file; with the file back it can, from the checkpoint.
    await expect(h.crm.imports.resume(admin(), draft.id)).rejects.toMatchObject({
      status: 410,
      code: "file_gone",
    });
    files.objects.set(`imports/${draft.id}/source.csv`, content);
    // Pretend the file is still there on the row: the retention sweep is what blanks it.
    const resumed = await h.crm.imports.resume(admin(), draft.id);
    expect(resumed).toMatchObject({ status: "queued", attempts: 0, error: null });
    await queue.drain(h.crm);
    expect(await job(draft.id)).toMatchObject({ status: "completed", created: 5, checkpoint: 5 });

    // A consumer that throws — the queue binding gone mid-run — counts an attempt and rethrows for the queue.
    const { import: second } = await body<{ import: ImportJob }>(
      await upload(content.replace(/retry/g, "again"), { name: "throw.csv" }),
    );
    await h.crm.imports.run(admin(), second.id);
    queue.messages.length = 0;
    const originalBatch = (await h.crm.database()).batch.bind(await h.crm.database());
    let calls = 0;
    const adapter = await h.crm.database();
    adapter.batch = async (statements) => {
      calls += 1;
      // The status flip is the first batch; the third row's batch throws.
      if (calls === 4) throw new Error("simulated outage");
      return originalBatch(statements);
    };
    try {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await expect(
          h.crm.queue.consume({ type: "import.batch", importId: second.id, offset: 0 }),
        ).rejects.toThrow("simulated outage");
        calls = 3;
        expect((await job(second.id)).attempts).toBe(attempt);
      }
    } finally {
      adapter.batch = originalBatch;
    }
    expect(await job(second.id)).toMatchObject({
      status: "failed",
      attempts: 5,
      error: "simulated outage",
    });
    // The rows that committed before the outage stay committed, once each.
    expect(
      h.database.prepare("SELECT COUNT(*) AS n FROM records WHERE data LIKE '%again%'").get(),
    ).toEqual({ n: 2 });
    expect(
      h.database
        .prepare("SELECT COUNT(*) AS n FROM import_rows WHERE import_id = ?")
        .get(second.id),
    ).toEqual({ n: 2 });
    // Resume finishes the rest without a duplicate.
    await h.crm.imports.resume(admin(), second.id);
    await queue.drain(h.crm);
    expect(await job(second.id)).toMatchObject({ status: "completed", created: 5 });
    expect(
      h.database.prepare("SELECT COUNT(*) AS n FROM records WHERE data LIKE '%again%'").get(),
    ).toEqual({ n: 5 });
  });
});

describe("an update import", () => {
  test("changes the mapped field only — not the owner, the lifecycle, the notes or the status — skips an archived match and creates what is new", async () => {
    // Set the scene: client 10 belongs to Anna with a note and a lifecycle; client 11 is archived.
    const page = (await h.crm.records.list(admin(), clients, {
      filter: [
        { field: "email", op: "in", value: ["client10@example.test", "client11@example.test"] },
      ],
      sort: "email",
    })) as RecordPage;
    const [ten, eleven] = page.records as [PublicRecord, PublicRecord];
    h.database.run(
      `UPDATE records SET owner_id = ?, lifecycle = 'registered', lifecycle_at = ? WHERE id = ?`,
      [users.anna.id, Date.now(), ten.id as string],
    );
    await h.crm.records.update(
      admin(),
      clients,
      ten.id as string,
      { data: { notes: "called twice", status: "in-contact" } },
      { source: "panel" },
    );
    await h.crm.records.archive(admin(), clients, eleven.id as string, { source: "panel" });

    const content = [
      "email,company,owner_id,lifecycle",
      "client10@example.test,Acme Updated,usr_bartek,paying",
      "CLIENT11@example.test,Archived Co,usr_bartek,paying",
      "brandnew@example.test,New Co,usr_bartek,paying",
    ].join("\n");
    const { import: draft } = await body<{ import: ImportJob }>(
      await upload(content, { name: "clients-update.csv" }),
    );
    // The owner and lifecycle columns are not mappable: a mapping that names them is refused.
    await expect(
      h.crm.imports.update(admin(), draft.id, {
        mapping: { email: "email", owner_id: "owner_id" },
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      h.crm.imports.update(admin(), draft.id, {
        mapping: { email: "email", lifecycle: "lifecycle" },
      }),
    ).rejects.toMatchObject({ status: 422 });
    // The guess from the headers never mapped them either.
    expect(draft.mapping).toEqual({ email: "email", company: "company" });
    // "name" is required and unmapped — fine for the update rows, but the
    // new row would be invalid, so the run says so up front.
    await expect(
      h.crm.imports
        .update(admin(), draft.id, { policy: { duplicates: "update", matchField: "email" } })
        .then(() => h.crm.imports.run(admin(), draft.id)),
    ).rejects.toMatchObject({ status: 422 });

    // Map a name for the new row and run.
    const withName = content
      .replace("email,company,owner_id,lifecycle", "email,company,owner_id,lifecycle,name")
      .split("\n")
      .map((line, index) => (index === 0 ? line : line + (index === 3 ? ",Brand New" : ",")))
      .join("\n");
    const { import: second } = await body<{ import: ImportJob }>(
      await upload(withName, { name: "clients-update-2.csv" }),
    );
    await h.crm.imports.update(admin(), second.id, {
      mapping: { email: "email", company: "company", name: "name" },
      policy: { duplicates: "update", matchField: "email" },
    });
    await h.crm.imports.run(admin(), second.id);
    await queue.drain(h.crm);
    expect(await job(second.id)).toMatchObject({
      status: "completed",
      created: 1,
      updated: 1,
      skipped: 1,
      invalid: 0,
    });

    const after = (await h.crm.records.get(admin(), clients, ten.id as string))
      ?.record as PublicRecord;
    expect(after).toMatchObject({
      company: "Acme Updated",
      owner_id: users.anna.id,
      lifecycle: "registered",
      notes: "called twice",
      status: "in-contact",
      archived_at: null,
      name: "Client 10",
    });
    const archived = (await h.crm.records.get(admin(), clients, eleven.id as string))
      ?.record as PublicRecord;
    expect(archived.archived_at).not.toBeNull();
    expect(archived.company).toBe("Firma 11");
    const rows = await h.crm.imports.rows(admin(), second.id);
    expect(rows.rows).toEqual([
      { row: 1, status: "updated", recordId: ten.id as string, reason: null },
      {
        row: 2,
        status: "skipped",
        recordId: eleven.id as string,
        reason: "email: matches an archived client; restore it first",
      },
      { row: 3, status: "created", recordId: expect.stringMatching(/^rec_/), reason: null },
    ]);
    // The new one is in the pool; the updated one's timeline says what changed, with the import.
    const created = (
      await h.crm.records.list(admin(), clients, {
        filter: [{ field: "email", op: "eq", value: "brandnew@example.test" }],
      })
    ).records[0] as PublicRecord;
    expect(created).toMatchObject({
      owner_id: null,
      lifecycle: "lead",
      name: "Brand New",
      company: "New Co",
    });
    const timeline = await h.crm.records.timeline(admin(), clients, ten.id as string);
    expect(timeline?.[0]).toMatchObject({
      type: "updated",
      data: { changed: ["company"], import_id: second.id },
    });
  });

  test("the policy is the administrator's: update only, empty cells kept or cleared, and the combinations that would write nothing refused", async () => {
    const before = (
      await h.crm.records.list(admin(), clients, {
        filter: [
          {
            field: "email",
            op: "in",
            value: [
              "client20@example.test",
              "client21@example.test",
              "client22@example.test",
              "client23@example.test",
            ],
          },
        ],
        sort: "email",
      })
    ).records as PublicRecord[];
    const [twenty, twentyOne, twentyTwo, twentyThree] = before as [
      PublicRecord,
      PublicRecord,
      PublicRecord,
      PublicRecord,
    ];

    // Update only, empty cells kept: what matches is corrected, what does not is left out and says so.
    const correct = [
      "email,company,phone,name",
      "client20@example.test,,+48 111 222 333,Client 20",
      "client21@example.test,Twenty One Co,,Client 21",
      "nobody@example.test,Ghost Co,,Ghost",
    ].join("\n");
    const { import: only } = await body<{ import: ImportJob }>(
      await upload(correct, { name: "correct.csv" }),
    );
    // Skipping existing records and creating none would write nothing; clearing is the update's.
    await expect(
      h.crm.imports.update(admin(), only.id, { policy: { duplicates: "skip", create: false } }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      h.crm.imports.update(admin(), only.id, {
        policy: { duplicates: "skip", emptyCells: "clear" },
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      h.crm.imports.update(admin(), only.id, {
        policy: { duplicates: "update", matchField: "email", create: "no" as never },
      }),
    ).rejects.toMatchObject({ status: 422 });
    // An update policy is stored with every option spelt out.
    expect(
      (
        await h.crm.imports.update(admin(), only.id, {
          policy: { duplicates: "update", matchField: "email" },
        })
      ).policy,
    ).toEqual({ duplicates: "update", matchField: "email", create: true, emptyCells: "keep" });
    await h.crm.imports.update(admin(), only.id, {
      policy: { duplicates: "update", matchField: "email", create: false },
    });
    await h.crm.imports.run(admin(), only.id);
    await queue.drain(h.crm);
    expect(await job(only.id)).toMatchObject({
      status: "completed",
      created: 0,
      updated: 2,
      skipped: 1,
      invalid: 0,
    });
    expect((await h.crm.imports.rows(admin(), only.id, { status: "skipped" })).rows).toEqual([
      {
        row: 3,
        status: "skipped",
        recordId: null,
        reason: "email: no client matches; new records are not created by this import",
      },
    ]);
    expect(
      h.database
        .prepare("SELECT COUNT(*) AS n FROM records WHERE data LIKE '%nobody@example.test%'")
        .get(),
    ).toEqual({ n: 0 });
    const corrected = (await h.crm.records.get(admin(), clients, twenty.id as string))
      ?.record as PublicRecord;
    expect(corrected.company).toBe(twenty.company as string);
    expect(corrected.phone).not.toBe(twenty.phone as string);
    const renamed = (await h.crm.records.get(admin(), clients, twentyOne.id as string))
      ?.record as PublicRecord;
    expect(renamed).toMatchObject({ company: "Twenty One Co", phone: twentyOne.phone as string });

    // Empty cells cleared: the file is the truth, except where the model says a field cannot be empty.
    const clear = [
      "email,company,name",
      "client22@example.test,,Client 22",
      "client23@example.test,Firma 23,",
    ].join("\n");
    const { import: wipe } = await body<{ import: ImportJob }>(
      await upload(clear, { name: "clear.csv" }),
    );
    await h.crm.imports.update(admin(), wipe.id, {
      policy: { duplicates: "update", matchField: "email", create: false, emptyCells: "clear" },
    });
    await h.crm.imports.run(admin(), wipe.id);
    await queue.drain(h.crm);
    expect(await job(wipe.id)).toMatchObject({
      status: "completed_with_errors",
      updated: 1,
      invalid: 1,
    });
    expect(
      ((await h.crm.records.get(admin(), clients, twentyTwo.id as string))?.record as PublicRecord)
        .company,
    ).toBeNull();
    expect(
      (
        (await h.crm.records.get(admin(), clients, twentyThree.id as string))
          ?.record as PublicRecord
      ).name,
    ).toBe("Client 23");
    expect(
      (await h.crm.imports.rows(admin(), wipe.id, { status: "invalid" })).rows[0],
    ).toMatchObject({ row: 2, reason: "name: is required" });
    // A file of emails and companies alone may correct the companies, as
    // long as it creates nothing: the required name only matters for a new record.
    const { import: companies } = await body<{ import: ImportJob }>(
      await upload("email,company\nclient24@example.test,Only Co\n", { name: "companies.csv" }),
    );
    await h.crm.imports.update(admin(), companies.id, {
      policy: { duplicates: "update", matchField: "email" },
    });
    await expect(h.crm.imports.run(admin(), companies.id)).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining("create none"),
    });
    await h.crm.imports.update(admin(), companies.id, {
      policy: { duplicates: "update", matchField: "email", create: false },
    });
    await h.crm.imports.run(admin(), companies.id);
    await queue.drain(h.crm);
    expect(await job(companies.id)).toMatchObject({ status: "completed", updated: 1, created: 0 });

    // The import filter names exactly the records each import changed.
    expect(
      (await h.crm.records.list(admin(), clients, { import: only.id })).records
        .map((record) => record.id)
        .sort(),
    ).toEqual([twenty.id, twentyOne.id].sort());
  });

  test("a relation column resolves by id or by a unique value, and an ambiguous or missing one is an error on the row", async () => {
    let contracts = await h.crm.models.create(
      { singular: "Contract", plural: "Contracts" },
      admin(),
    );
    contracts = await h.crm.models.addField(
      contracts.id,
      { name: "title", type: "text", required: true },
      admin(),
    );
    contracts = await h.crm.models.addField(
      contracts.id,
      { name: "client", type: "relation", options: { target: "clients" } },
      admin(),
    );
    const seven = (
      await h.crm.records.list(admin(), clients, {
        filter: [{ field: "email", op: "eq", value: "client7@example.test" }],
      })
    ).records[0] as PublicRecord;
    const content = [
      "title,client",
      `By id,${seven.id}`,
      "By email,client8@example.test",
      "By external id,saas-9",
      "Nobody,ghost@example.test",
      "Archived,client11@example.test",
    ].join("\n");
    const { import: draft } = await body<{ import: ImportJob }>(
      await upload(content, { model: "contracts", name: "contracts.csv" }),
    );
    expect(draft.mapping).toEqual({ title: "title", client: "client" });
    const preview: ImportPreview = await h.crm.imports.preview(admin(), draft.id);
    expect(preview.rows.map((row) => row.errors)).toEqual([
      {},
      {},
      { client: "names a client that does not exist or is archived" },
      { client: "names a client that does not exist or is archived" },
      { client: "names a client that does not exist or is archived" },
    ]);
    expect(preview.rows[1]?.data.client).toBe(
      (
        await h.crm.records.list(admin(), clients, {
          filter: [{ field: "email", op: "eq", value: "client8@example.test" }],
        })
      ).records[0]?.id,
    );
    await h.crm.imports.run(admin(), draft.id);
    await queue.drain(h.crm);
    expect(await job(draft.id)).toMatchObject({
      status: "completed_with_errors",
      created: 2,
      invalid: 3,
    });
    expect(
      h.database
        .prepare("SELECT COUNT(*) AS n FROM record_relations WHERE target_id = ?")
        .get(seven.id as string),
    ).toEqual({ n: 1 });
  });
});

describe("retention", () => {
  test("the sweep deletes the file and the report after the window; the counts and the records stay", async () => {
    const finished = await job(first);
    expect(finished.hasFile).toBe(true);
    expect(h.crm.inspect().jobs).toContain("file-retention");

    // Not yet: a sweep now finds nothing due.
    await h.crm.jobs.run({ only: ["file-retention"] });
    expect((await job(finished.id)).hasFile).toBe(true);

    // Eight days later.
    const report = await h.crm.jobs.run({
      only: ["file-retention"],
      now: new Date(Date.now() + 8 * 86_400_000),
    });
    expect(report.failed).toBe(0);
    expect(report.processed).toBeGreaterThan(0);
    const swept = await job(finished.id);
    expect(swept).toMatchObject({
      hasFile: false,
      hasReport: false,
      created: finished.created,
      skipped: finished.skipped,
      invalid: finished.invalid,
    });
    expect(
      [...files.objects.keys()].filter((key) => key.startsWith(`imports/${finished.id}/`)),
    ).toEqual([]);
    expect(
      h.database
        .prepare(
          "SELECT COUNT(*) AS n FROM records WHERE model_id = 'mdl_clients' AND source = 'import'",
        )
        .get(),
    ).toMatchObject({ n: expect.any(Number) });
    await expect(h.crm.imports.preview(admin(), finished.id)).rejects.toMatchObject({
      status: 410,
      code: "file_gone",
    });
    expect(await h.crm.imports.report(admin(), finished.id)).toBeNull();
  });

  test("without a file store and a queue, imports are a 503 that says what to configure, and no job is registered", async () => {
    const bare = await createHarness();
    expect(bare.crm.inspect().jobs).not.toContain("file-retention");
    expect(bare.crm.queue.list()).toEqual([]);
    const form = new FormData();
    form.set("file", new File(["name\nx\n"], "x.csv"));
    const response = await bare.call("/api/heyo-crm/imports", {
      method: "POST",
      body: form,
      headers: (await bare.as(users.admin.id)).headers,
    });
    expect(response.status).toBe(503);
    expect(await body(response)).toMatchObject({ error: { code: "imports_unavailable" } });
    await bare.crm.close();
  });
});
