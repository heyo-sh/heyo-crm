import { sessionCookieName } from "../auth/service";
import type { CrmInstance } from "../types/instance";
import type { JsonObject } from "../types/json";
import type { RouteRecord } from "../types/routes";

/**
 * The OpenAPI document, generated from the router.
 *
 * Generated from the same `RouteRecord` list the handler matches against,
 * so a route that exists is in here and a route that is in here exists. The
 * SaaS integration is written against this document instead of a
 * per-language SDK.
 */
export function buildOpenApi(crm: CrmInstance, routes: RouteRecord[]): JsonObject {
  const config = crm._config;

  // A null prototype: the keys are route paths, and an object that cannot
  // be prototype-polluted costs nothing.
  const paths: JsonObject = Object.create(null) as JsonObject;
  for (const route of routes) {
    const path = openApiPath(route.path);
    const entry = (paths[path] as JsonObject | undefined) ?? {};
    entry[route.method.toLowerCase()] = operation(route);
    paths[path] = entry;
  }

  return {
    openapi: "3.1.0",
    info: {
      title: `${config.admin.title} — CRM API`,
      // A fingerprint of the paths rather than the package version: what a
      // client needs to notice is the contract moving under it.
      version: fingerprint(paths),
      description: [
        "Generated from the Heyo CRM router. Every endpoint below is served by `crm.handler`.",
        "",
        "Errors are `{ error: { message, code, status, details? } }`; branch on `code`.",
      ].join("\n"),
    },
    servers: [{ url: config.basePath }],
    tags: tags(),
    security: [{ bearerAuth: [] }, { sessionCookie: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "A session token or an API key. API keys start with `crm_`, so one header serves both.",
        },
        sessionCookie: {
          type: "apiKey",
          in: "cookie",
          name: sessionCookieName,
          description: "Set by the sign-in routes; what the panel uses.",
        },
      },
      schemas: schemas(),
    },
    paths,
    "x-heyo-crm": {
      basePath: config.basePath,
      adminPath: `${config.basePath}${config.admin.path}`,
    },
  };
}

function operation(route: RouteRecord): JsonObject {
  const spec = route.openapi;
  const parameters = [...(spec?.parameters ?? [])];
  // A path parameter the route declares but the fragment forgot would
  // produce a document a generated client cannot call.
  for (const name of pathParams(route.path)) {
    if (!parameters.some((parameter) => (parameter as JsonObject).name === name)) {
      parameters.push({ name, in: "path", required: true, schema: { type: "string" } });
    }
  }

  return {
    operationId: operationId(route),
    summary: spec?.summary ?? `${route.method} ${route.path}`,
    ...(spec?.description === undefined ? {} : { description: spec.description }),
    tags: spec?.tags ?? ["other"],
    ...(parameters.length === 0 ? {} : { parameters }),
    ...(spec?.requestBody === undefined ? {} : { requestBody: spec.requestBody }),
    responses: {
      ...(spec?.responses ?? { "200": { description: "Success." } }),
      "400": {
        description: "The request could not be read.",
        content: { "application/json": { schema: errorRef() } },
      },
      "401": {
        description: "No session, no API key, or a spent credential.",
        content: { "application/json": { schema: errorRef() } },
      },
    },
    // `security: false` on the fragment marks a door that has to work for a
    // stranger — a sign-in, the health check, the panel's own HTML.
    ...(spec?.security === false ? { security: [] } : {}),
  };
}

function errorRef(): JsonObject {
  return { $ref: "#/components/schemas/Error" };
}

function schemas(): JsonObject {
  return {
    Error: {
      type: "object",
      required: ["error"],
      properties: {
        error: {
          type: "object",
          required: ["message", "code", "status"],
          properties: {
            message: { type: "string" },
            code: {
              type: "string",
              description:
                "Machine-readable: not_found, forbidden, validation_failed, conflict, rate_limited, …",
            },
            status: { type: "integer" },
            details: {},
          },
        },
      },
    },
    Actor: {
      type: "object",
      properties: {
        id: { type: "string" },
        source: { type: "string", enum: ["session", "api-key"] },
        role: { type: ["string", "null"], enum: ["admin", "sales", null] },
        permissions: { type: "array", items: { type: "string" } },
        scope: {
          type: "string",
          enum: ["own", "all"],
          description: "A salesperson's reach: their own records or every live one.",
        },
      },
    },
    User: {
      type: "object",
      properties: {
        id: { type: "string" },
        email: { type: "string", format: "email" },
        name: { type: ["string", "null"] },
        role: { type: "string", enum: ["admin", "sales"] },
        status: { type: "string", enum: ["active", "invited", "disabled"] },
        access: {
          type: "string",
          enum: ["edit", "read"],
          description:
            "`read`: a salesperson who may look but not change. Always `edit` for an administrator.",
        },
        scope: {
          type: "string",
          enum: ["own", "all"],
          description:
            "`own`: a salesperson's own records only. Always `all` for an administrator.",
        },
        lastLoginAt: { type: ["string", "null"], format: "date-time" },
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
      },
    },
    Member: {
      type: "object",
      description: "Somebody a team member field may name.",
      properties: {
        id: { type: "string" },
        name: { type: ["string", "null"] },
        email: { type: "string", format: "email" },
        role: { type: "string", enum: ["admin", "sales"] },
      },
    },
    Session: {
      type: "object",
      properties: {
        actor: { oneOf: [{ $ref: "#/components/schemas/Actor" }, { type: "null" }] },
        user: { oneOf: [{ $ref: "#/components/schemas/User" }, { type: "null" }] },
      },
    },
    SignedIn: {
      type: "object",
      description:
        "A session that has just been opened. The token is in the `Set-Cookie` header, never in the body.",
      required: ["status", "expiresAt", "user", "actor"],
      properties: {
        status: { type: "string", enum: ["signed-in"] },
        expiresAt: { type: "string", format: "date-time" },
        user: { $ref: "#/components/schemas/User" },
        actor: { $ref: "#/components/schemas/Actor" },
      },
    },
    IssuedLink: {
      type: "object",
      description:
        "A single-use link, shown once. The CRM never sends email; the administrator passes it on.",
      required: ["token", "url", "expiresAt"],
      properties: {
        token: { type: "string" },
        url: { type: "string", format: "uri" },
        expiresAt: { type: "string", format: "date-time" },
      },
    },
    Invite: {
      type: "object",
      required: ["user", "token", "url", "expiresAt"],
      properties: {
        user: { $ref: "#/components/schemas/User" },
        token: { type: "string" },
        url: { type: "string", format: "uri" },
        expiresAt: { type: "string", format: "date-time" },
      },
    },
    TokenPreview: {
      type: "object",
      description: "What a link will do when used: whose account, which role, until when.",
      properties: {
        kind: { type: "string", enum: ["invite", "reset"] },
        email: { type: "string", format: "email" },
        name: { type: ["string", "null"] },
        role: { type: "string", enum: ["admin", "sales"] },
        expiresAt: { type: "string", format: "date-time" },
      },
    },
    ApiKey: {
      type: "object",
      description:
        "A key as listed. The value itself is answered once, when it is issued, and never again.",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        prefix: { type: "string", description: "The visible head of the key." },
        last4: { type: "string" },
        scopes: {
          type: "array",
          items: { type: "string", enum: ["clients:read", "clients:write", "events:write"] },
        },
        createdBy: { type: ["string", "null"] },
        lastUsedAt: { type: ["string", "null"], format: "date-time" },
        expiresAt: { type: ["string", "null"], format: "date-time" },
        revokedAt: { type: ["string", "null"], format: "date-time" },
        createdAt: { type: "string", format: "date-time" },
      },
    },
    IssuedApiKey: {
      allOf: [
        { $ref: "#/components/schemas/ApiKey" },
        {
          type: "object",
          required: ["key"],
          properties: {
            key: { type: "string", description: "The value. Shown once; the server keeps a hash." },
          },
        },
      ],
    },
    Webhook: {
      type: "object",
      properties: {
        id: { type: "string" },
        url: { type: "string", format: "uri" },
        events: { type: "array", items: { type: "string" } },
        active: { type: "boolean" },
        createdBy: { type: ["string", "null"] },
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
      },
    },
    WebhookDelivery: {
      type: "object",
      properties: {
        id: { type: "string" },
        webhookId: { type: "string" },
        eventId: { type: "string" },
        eventType: { type: "string" },
        status: { type: "string", enum: ["pending", "delivered", "failed"] },
        attempt: { type: "integer" },
        responseStatus: { type: ["integer", "null"] },
        responseBody: {
          type: ["string", "null"],
          description: "The receiver's answer, truncated.",
        },
        error: { type: ["string", "null"] },
        nextAttemptAt: { type: ["string", "null"], format: "date-time" },
        deliveredAt: { type: ["string", "null"], format: "date-time" },
        createdAt: { type: "string", format: "date-time" },
        requestBody: {
          $ref: "#/components/schemas/WebhookPayload",
          description: "With `includeBody`. Null once the client was deleted for good.",
        },
      },
    },
    WebhookPayload: {
      type: "object",
      description:
        "What a receiver gets, signed. `client` carries only `id` once the client was deleted for good, and is null for `webhook.test`.",
      required: ["id", "type", "occurred_at", "client", "owner", "previous_owner"],
      properties: {
        id: {
          type: "string",
          description: "The event id. Deduplicate on it: a retry and a replay carry the same one.",
        },
        type: {
          type: "string",
          enum: [
            "client.assigned",
            "client.unassigned",
            "client.reassigned",
            "client.updated",
            "client.archived",
            "webhook.test",
          ],
        },
        occurred_at: { type: "string", format: "date-time" },
        client: {
          type: ["object", "null"],
          properties: {
            id: { type: "string" },
            external_id: { type: ["string", "null"] },
            email: { type: ["string", "null"] },
            name: { type: ["string", "null"] },
            lifecycle: { type: ["string", "null"] },
          },
        },
        owner: { $ref: "#/components/schemas/WebhookOwner" },
        previous_owner: { $ref: "#/components/schemas/WebhookOwner" },
        data: {
          type: "object",
          description: "Small and structural: a batch id, the changed field names, a test message.",
        },
      },
    },
    WebhookOwner: {
      type: ["object", "null"],
      properties: {
        id: { type: "string" },
        name: { type: ["string", "null"] },
        email: { type: ["string", "null"] },
      },
    },
    StoredEvent: {
      type: "object",
      description: "An event the SaaS sent, whatever became of it.",
      properties: {
        id: { type: "string", description: "The CRM's id." },
        externalId: { type: "string", description: "The SaaS's id, unique per key." },
        type: { type: "string" },
        occurredAt: { type: "string", format: "date-time" },
        lifecycle: {
          type: ["string", "null"],
          description: "The lifecycle the type implies, or null for a type of the SaaS's own.",
        },
        client: {
          type: "object",
          properties: {
            externalId: { type: ["string", "null"] },
            email: { type: ["string", "null"] },
          },
        },
        data: { type: ["object", "null"] },
        status: { type: "string", enum: ["processed", "unmatched", "dismissed"] },
        reason: { type: ["string", "null"], enum: ["no_match", "conflict", "archived", null] },
        recordId: { type: ["string", "null"], description: "The client it was applied to." },
        createdAt: { type: "string", format: "date-time" },
        processedAt: { type: ["string", "null"], format: "date-time" },
      },
    },
    ActivityEntry: {
      type: "object",
      description: "One line of the audit trail.",
      required: ["id", "action", "actor", "subjectType", "subjectId", "details", "createdAt"],
      properties: {
        id: { type: "string" },
        action: {
          type: "string",
          description:
            "Dotted, past tense: `allocation.assign`, `field.created`, `auth.sign_in.failed`.",
        },
        actor: {
          type: ["object", "null"],
          properties: {
            id: { type: "string" },
            source: { type: ["string", "null"], enum: ["session", "api-key", null] },
            name: { type: ["string", "null"] },
            email: { type: ["string", "null"] },
          },
        },
        subjectType: { type: ["string", "null"] },
        subjectId: { type: ["string", "null"] },
        details: {
          type: ["object", "null"],
          description: "Ids, fields and counts. Never a copy of personal data.",
        },
        createdAt: { type: "string", format: "date-time" },
      },
    },
    ActivityPage: {
      type: "object",
      required: ["entries", "total"],
      properties: {
        entries: { type: "array", items: { $ref: "#/components/schemas/ActivityEntry" } },
        total: { type: "integer" },
      },
    },
    EventIngestResult: {
      type: "object",
      required: ["event", "client", "replayed"],
      properties: {
        event: { $ref: "#/components/schemas/StoredEvent" },
        client: {
          oneOf: [{ $ref: "#/components/schemas/SaasClient" }, { type: "null" }],
          description: "The client the event was applied to; null while it waits in Unmatched.",
        },
        replayed: {
          type: "boolean",
          description: "The same event id was seen before; nothing was written.",
        },
      },
    },
    SaasClient: {
      type: "object",
      description:
        "A client as the SaaS may see it: the fields `integration.apiFields` allows, the two states and the owner. Never the notes.",
      required: ["id", "external_id", "lifecycle", "status", "owner"],
      properties: {
        id: { type: "string" },
        external_id: { type: ["string", "null"] },
        name: { type: ["string", "null"] },
        email: { type: ["string", "null"] },
        phone: { type: ["string", "null"] },
        company: { type: ["string", "null"] },
        lifecycle: {
          type: ["string", "null"],
          enum: ["lead", "registered", "active", "paying", "churned", null],
        },
        lifecycle_at: { type: ["string", "null"], format: "date-time" },
        status: {
          type: ["string", "null"],
          description: "The salesperson's status. Read-only for the SaaS.",
        },
        owner: { $ref: "#/components/schemas/WebhookOwner" },
        created_at: { type: ["string", "null"], format: "date-time" },
        updated_at: { type: ["string", "null"], format: "date-time" },
      },
    },
    Model: {
      type: "object",
      description: "A model as the schema editor sees it: every field, archived ones included.",
      properties: {
        id: { type: "string" },
        slug: { type: "string" },
        singular: { type: "string" },
        plural: { type: "string" },
        icon: { type: ["string", "null"] },
        system: { type: "boolean", description: "The built-in Clients model." },
        titleField: { type: ["string", "null"] },
        defaultColumns: { type: "array", items: { type: "string" } },
        editableColumns: {
          type: "array",
          items: { type: "string" },
          description: "Fields the table lets you change in place, without opening the record.",
        },
        position: { type: "integer" },
        revision: { type: "integer", description: "Bumped by every schema change." },
        archivedAt: { type: ["string", "null"], format: "date-time" },
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
        fields: { type: "array", items: { $ref: "#/components/schemas/Field" } },
      },
    },
    Field: {
      type: "object",
      properties: {
        id: { type: "string" },
        modelId: { type: "string" },
        name: { type: "string", description: "The key in the record. Never changes." },
        type: {
          type: "string",
          enum: [
            "text",
            "textarea",
            "number",
            "boolean",
            "date",
            "datetime",
            "email",
            "phone",
            "url",
            "select",
            "multiselect",
            "relation",
            "user",
          ],
        },
        label: { type: "string" },
        description: { type: ["string", "null"] },
        required: { type: "boolean" },
        unique: { type: "boolean" },
        indexed: { type: "boolean" },
        locked: { type: "boolean", description: "A built-in field the product reads by name." },
        defaultValue: {},
        options: {
          type: "object",
          description:
            "The type's own: a select's `options`, a relation's `target` and `multiple`, a number's bounds, a team member field's `owner` — true on the one field per model whose value is the record's `owner_id`.",
        },
        position: { type: "integer" },
        archivedAt: { type: ["string", "null"], format: "date-time" },
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
      },
    },
    Record: {
      type: "object",
      description:
        "The model's fields by name, flat, beside the system columns. `lifecycle` and `lifecycle_at` are on clients only.",
      properties: {
        id: { type: "string" },
        model: { type: "string", description: "The model's slug." },
        owner_id: { type: ["string", "null"] },
        owner: {
          type: ["object", "null"],
          properties: {
            id: { type: "string" },
            name: { type: ["string", "null"] },
            email: { type: ["string", "null"] },
          },
        },
        external_id: { type: ["string", "null"] },
        lifecycle: {
          type: ["string", "null"],
          enum: ["lead", "registered", "active", "paying", "churned", null],
        },
        lifecycle_at: { type: ["string", "null"], format: "date-time" },
        source: { type: ["string", "null"], enum: ["panel", "api", "import", "saas", "cli", null] },
        version: { type: "integer" },
        created_at: { type: "string", format: "date-time" },
        updated_at: { type: "string", format: "date-time" },
        archived_at: { type: ["string", "null"], format: "date-time" },
        related: {
          type: "object",
          description:
            'On a single record: relation targets by id, `{ id, model, title, archived }`, as far as the caller may read them — and the team members its team member fields (the owner included) name, under `model: "users"`, with `archived` for a deactivated account.',
          additionalProperties: { $ref: "#/components/schemas/RelatedRecord" },
        },
      },
      additionalProperties: true,
    },
    RelatedRecord: {
      type: "object",
      properties: {
        id: { type: "string" },
        model: { type: "string" },
        title: { type: ["string", "null"] },
        archived: { type: "boolean" },
      },
    },
    RecordPage: {
      type: "object",
      properties: {
        records: { type: "array", items: { $ref: "#/components/schemas/Record" } },
        related: {
          type: "object",
          additionalProperties: { $ref: "#/components/schemas/RelatedRecord" },
        },
        limit: { type: "integer" },
        offset: { type: "integer" },
        total: { type: ["integer", "null"], description: "Only with `count=true`." },
        hasNextPage: { type: "boolean" },
      },
    },
    TimelineEntry: {
      type: "object",
      properties: {
        id: { type: "string" },
        type: {
          type: "string",
          description:
            "created, updated, imported, archived, restored, assigned, unassigned, reassigned, event.",
        },
        data: {
          type: "object",
          description:
            "Structural: changed field names, before/after for choices and dates, an import id. Never a note or an email.",
        },
        actor: {
          type: ["object", "null"],
          properties: {
            id: { type: "string" },
            source: { type: "string", enum: ["session", "api-key"] },
            name: { type: ["string", "null"] },
          },
        },
        createdAt: { type: "string", format: "date-time" },
      },
    },
    BulkResult: {
      type: "object",
      properties: {
        affected: { type: "integer" },
        remaining: {
          type: "integer",
          description: "How many more the same call would reach; loop until 0.",
        },
      },
    },
    ImportPolicy: {
      type: "object",
      required: ["duplicates"],
      properties: {
        duplicates: {
          type: "string",
          enum: ["skip", "update"],
          description:
            "`skip` leaves an existing record alone; `update` overwrites its mapped fields.",
        },
        matchField: {
          type: "string",
          description: "A unique field's name or `external_id`. Required for `update`.",
        },
        create: {
          type: "boolean",
          description:
            "`update` only. Whether a row that matches nothing becomes a new record. Defaults to true.",
        },
        emptyCells: {
          type: "string",
          enum: ["keep", "clear"],
          description:
            "`update` only. Whether an empty cell keeps the record's value or clears it. Defaults to keep.",
        },
      },
    },
    Import: {
      type: "object",
      properties: {
        id: { type: "string" },
        model: { type: "string" },
        modelId: { type: "string" },
        fileName: { type: "string" },
        fileSize: { type: "integer" },
        hasFile: { type: "boolean" },
        hasReport: { type: "boolean" },
        delimiter: { type: "string" },
        columns: { type: "array", items: { type: "string" } },
        rowCount: { type: "integer" },
        mapping: { type: "object", additionalProperties: { type: "string" } },
        policy: { $ref: "#/components/schemas/ImportPolicy" },
        schemaRevision: { type: "integer" },
        status: {
          type: "string",
          enum: ["draft", "queued", "processing", "completed", "completed_with_errors", "failed"],
        },
        checkpoint: { type: "integer", description: "Rows with a result." },
        created: { type: "integer" },
        updated: { type: "integer" },
        skipped: { type: "integer" },
        invalid: { type: "integer" },
        attempts: { type: "integer" },
        error: { type: ["string", "null"] },
        createdBy: { type: ["string", "null"] },
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
        startedAt: { type: ["string", "null"], format: "date-time" },
        finishedAt: { type: ["string", "null"], format: "date-time" },
      },
    },
    ImportRow: {
      type: "object",
      properties: {
        row: { type: "integer", description: "1-based data row; the header is not counted." },
        status: { type: "string", enum: ["created", "updated", "skipped", "invalid"] },
        recordId: { type: ["string", "null"] },
        reason: {
          type: ["string", "null"],
          description: "A field and a rule; never a value from the file.",
        },
      },
    },
    ImportPreview: {
      type: "object",
      properties: {
        columns: { type: "array", items: { type: "string" } },
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: {
              row: { type: "integer" },
              cells: { type: "array", items: { type: "string" } },
              data: { type: "object" },
              externalId: { type: ["string", "null"] },
              errors: { type: "object", additionalProperties: { type: "string" } },
            },
          },
        },
        total: { type: "integer" },
        invalid: { type: "integer" },
        unmappedRequired: { type: "array", items: { type: "string" } },
      },
    },
    AllocationUser: {
      type: ["object", "null"],
      properties: {
        id: { type: "string" },
        name: { type: ["string", "null"] },
        email: { type: ["string", "null"] },
      },
    },
    AllocationBatch: {
      type: "object",
      description:
        "One allocation, reassignment or release: who, when, from what scope, to whom, how many. `assigned` always equals `requested` — a batch that could not is not a batch.",
      properties: {
        id: { type: "string" },
        model: { type: "string", description: "The model's slug." },
        modelId: { type: "string" },
        kind: { type: "string", enum: ["assign", "reassign", "release"] },
        to: { $ref: "#/components/schemas/AllocationUser" },
        from: { $ref: "#/components/schemas/AllocationUser" },
        requested: { type: "integer" },
        assigned: { type: "integer" },
        scope: {
          type: "object",
          description:
            '`{ kind: "ids" }` or `{ kind: "query", count, import?, filter?, search?, view? }`.',
        },
        idempotencyKey: { type: "string" },
        createdBy: { $ref: "#/components/schemas/AllocationUser" },
        createdAt: { type: "string", format: "date-time" },
        items: {
          type: "array",
          description: "On one batch: the records it moved.",
          items: {
            type: "object",
            properties: {
              recordId: { type: "string" },
              previousOwnerId: { type: ["string", "null"] },
            },
          },
        },
      },
    },
    AllocationResult: {
      type: "object",
      required: ["batch", "replayed"],
      properties: {
        batch: { $ref: "#/components/schemas/AllocationBatch" },
        replayed: {
          type: "boolean",
          description: "The key had been used with this request before; nothing was written.",
        },
      },
    },
    AllocationPreview: {
      type: "object",
      properties: {
        available: {
          type: "integer",
          description: "Eligible in the scope right now. Not a reservation.",
        },
        requested: { type: "integer" },
        limit: { type: "integer", description: "The most one batch moves." },
        to: { $ref: "#/components/schemas/AllocationUser" },
        from: { $ref: "#/components/schemas/AllocationUser" },
      },
    },
    SalesOverview: {
      type: "object",
      properties: {
        pool: {
          type: ["integer", "null"],
          description: "Active clients without an owner. `null` for a salesperson.",
        },
        team: {
          type: "array",
          items: {
            type: "object",
            properties: {
              user: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  name: { type: ["string", "null"] },
                  email: { type: "string" },
                  role: { type: "string", enum: ["admin", "sales"] },
                  status: { type: "string", enum: ["active", "invited", "disabled"] },
                },
              },
              allocated: { type: "integer" },
              inContact: { type: "integer" },
              registered: { type: "integer", description: "Lifecycle past `lead`." },
              paying: { type: "integer" },
              due: { type: "integer", description: "Next contact today or overdue." },
              lastActivityAt: { type: ["string", "null"], format: "date-time" },
            },
          },
        },
      },
    },
    Health: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["ok", "degraded"] },
        setup: {
          type: "string",
          enum: ["pending", "done", "unknown"],
          description: "`pending` until the first administrator exists.",
        },
        database: { type: "string", enum: ["ok", "error"] },
      },
    },
    JobRunReport: {
      type: "object",
      properties: {
        ranAt: { type: "string", format: "date-time" },
        processed: { type: "integer" },
        failed: { type: "integer" },
        results: {
          type: "array",
          items: {
            type: "object",
            properties: {
              job: { type: "string" },
              processed: { type: "integer" },
              failed: { type: "integer" },
              more: { type: "boolean", description: "More was waiting than `limit` allowed." },
            },
          },
        },
      },
    },
    JobFailure: {
      type: "object",
      properties: {
        id: { type: "string" },
        type: { type: "string" },
        payload: { type: ["object", "null"] },
        error: { type: ["string", "null"] },
        attempts: { type: "integer" },
        createdAt: { type: ["string", "null"], format: "date-time" },
      },
    },
  };
}

function tags(): JsonObject[] {
  return [
    { name: "auth", description: "Sign-in, sessions, the team and API keys." },
    { name: "clients", description: "The built-in model: the people the sales team works." },
    { name: "records", description: "The records of every model the administrator defined." },
    { name: "models", description: "The schema: models and fields, as rows." },
    { name: "imports", description: "CSV imports: upload, mapping, preview, run, result." },
    {
      name: "allocations",
      description: "Exactly N clients to one salesperson, or none; the history of it.",
    },
    { name: "sales", description: "The sales team, counted." },
    {
      name: "saas",
      description: "The API the SaaS calls: events in, clients and their owner out.",
    },
    {
      name: "events",
      description: "The SaaS's events: the log, and those that wait for an administrator.",
    },
    { name: "webhooks", description: "Outgoing webhooks and their delivery log." },
    { name: "activity", description: "The audit trail." },
    { name: "jobs", description: "The sweeps." },
    { name: "admin", description: "The panel." },
    { name: "system", description: "Health and this document." },
  ];
}

/** `/clients/:id` is how the router matches; `/clients/{id}` is how OpenAPI says it. */
function openApiPath(path: string): string {
  return path
    .split("/")
    .map((segment) =>
      segment.startsWith(":") ? `{${segment.slice(1)}}` : segment === "*" ? "{path}" : segment,
    )
    .join("/");
}

function pathParams(path: string): string[] {
  return path
    .split("/")
    .filter((segment) => segment.startsWith(":") || segment === "*")
    .map((segment) => (segment === "*" ? "path" : segment.slice(1)));
}

function operationId(route: RouteRecord): string {
  const parts = route.path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) =>
      segment.startsWith(":") ? `by-${segment.slice(1)}` : segment === "*" ? "asset" : segment,
    );
  return [route.method.toLowerCase(), ...parts].join("-").replaceAll(/[^a-zA-Z0-9-]/g, "-");
}

/**
 * A short, stable hash of the generated paths, used as `info.version`.
 * FNV-1a because it has to produce the same answer on Node, Bun and Workers
 * without a crypto call in a response path.
 */
function fingerprint(paths: JsonObject): string {
  const text = JSON.stringify(Object.keys(paths).sort());
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `0.0.0+${hash.toString(16).padStart(8, "0")}`;
}
