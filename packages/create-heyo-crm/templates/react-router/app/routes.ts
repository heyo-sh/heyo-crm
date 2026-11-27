import { index, route, type RouteConfig } from "@react-router/dev/routes";

export default [
  // `/` goes to the panel. The CRM is an application, not an add-on to a site.
  index("routes/home.tsx"),
  // One splat route for the entire CRM: the API for the panel, the API for
  // your SaaS, the OpenAPI document and the panel itself.
  route("api/heyo-crm/*", "routes/api.heyo-crm.$.ts"),
] satisfies RouteConfig;
