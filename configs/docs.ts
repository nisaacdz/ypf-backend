import swaggerJsdoc from "swagger-jsdoc";
import variables from "@/configs/env";
import fs from "fs";
import path from "path";
import yaml from "js-yaml";

/**
 * Load all YAML files from a directory
 */
function loadYamlFiles(directory: string): any[] {
  const files: any[] = [];
  const dirPath = path.join(process.cwd(), directory);

  if (!fs.existsSync(dirPath)) {
    return files;
  }

  const entries = fs.readdirSync(dirPath);

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry);
    const stat = fs.statSync(fullPath);

    if (stat.isFile() && entry.endsWith(".yaml")) {
      const content = fs.readFileSync(fullPath, "utf8");
      // Use safeLoad to prevent arbitrary code execution from malicious YAML
      const parsed = yaml.load(content, { schema: yaml.CORE_SCHEMA });
      files.push(parsed);
    }
  }

  return files;
}

/**
 * Merge component schemas from YAML files
 */
function loadComponentSchemas(): Record<string, any> {
  const schemas = loadYamlFiles("swagger/components");
  const merged: Record<string, any> = {};

  for (const schema of schemas) {
    Object.assign(merged, schema);
  }

  return merged;
}

/**
 * Merge paths from YAML files
 */
function loadPaths(): Record<string, any> {
  const pathFiles = loadYamlFiles("swagger/paths");
  const merged: Record<string, any> = {};

  for (const pathFile of pathFiles) {
    Object.assign(merged, pathFile);
  }

  return merged;
}

const swaggerOptions: swaggerJsdoc.Options = {
  definition: {
    openapi: "3.0.0",
    info: {
      title: "YPF Africa API",
      version: variables.app.version,
      description:
        "The shared service behind the YPF Africa suite: UMS, Finance, People, Studio and Pulse. " +
        "All routes live under `/api/v1` and use JSON. Signed-in requests carry the session in an " +
        "httpOnly cookie; staff and admin routes also need two-step sign-in.",
    },
    servers: [
      {
        // Relative: "Try it out" calls the server the docs are opened on. The
        // host/port form gave http://0.0.0.0:<port> in production.
        url: "/",
        description: variables.app.isProduction ? "This server (production)" : "This server (development)",
      },
    ],
    components: {
      securitySchemes: {
        cookieAuth: {
          type: "apiKey",
          in: "cookie",
          name: "access_token",
          description: "Authentication token stored in httpOnly cookie",
        },
      },
      schemas: loadComponentSchemas(),
    },
    paths: loadPaths(),
    tags: [
      {
        name: "Dashboard",
        description: "Admin dashboard statistics and activity",
      },
      { name: "Events", description: "Event management endpoints" },
      { name: "Projects", description: "Project management endpoints" },
      { name: "Applications", description: "Application management endpoints" },
      {
        name: "Authentication",
        description: "Authentication and authorization",
      },
      { name: "Members", description: "Member management endpoints" },
      { name: "Donations", description: "Donation management endpoints" },
      { name: "Users", description: "User management endpoints" },
      { name: "Chapters", description: "Chapter management endpoints" },
      { name: "Committees", description: "Committee management endpoints" },
      { name: "Partnerships", description: "Partnership management endpoints" },
      { name: "Shop", description: "Shop product management endpoints" },
      { name: "Dues", description: "Member dues management endpoints" },
      {
        name: "Announcements",
        description: "Announcement management endpoints",
      },
      { name: "Transactions", description: "Financial transaction endpoints" },
      { name: "Constituents", description: "Constituent management endpoints" },
    ],
  },
  apis: [],
};

export const swaggerSpec = swaggerJsdoc(swaggerOptions);

/**
 * YPF branding for the Swagger UI page at /docs: purple top bar with the
 * YPF logo, orange actions, and the brand's teal and purple for methods.
 */
export const swaggerUiOptions = {
  customSiteTitle: "YPF Africa API reference",
  customfavIcon: "/favicon.png",
  customCss: `
    body { background: #faf8fc; }
    .swagger-ui, .swagger-ui .info .title, .swagger-ui .opblock-tag { font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; }
    .swagger-ui .topbar { background: linear-gradient(160deg, #4c1f78 0%, #2e1149 100%); padding: 14px 0; border-bottom: 3px solid #ff7f0b; }
    .swagger-ui .topbar .wrapper { padding: 0 20px; }
    .swagger-ui .topbar-wrapper a { max-width: none; }
    .swagger-ui .topbar-wrapper a svg, .swagger-ui .topbar-wrapper img { display: none; }
    .swagger-ui .topbar-wrapper a::before {
      content: "YPF Africa  ·  API reference";
      display: flex; align-items: center; gap: 10px;
      min-height: 40px;
      background: url(/logo.png) 2px center / 36px 36px no-repeat, radial-gradient(circle at 20px 50%, rgba(255,255,255,.35) 19.5px, transparent 20.5px);
      padding-left: 50px;
      color: #fff; font-weight: 600; font-size: 16px; letter-spacing: -0.01em; white-space: pre;
    }
    .swagger-ui .topbar .download-url-wrapper { display: none; }
    .swagger-ui .info { margin: 36px 0 24px; }
    .swagger-ui .info .title { color: #1d1626; letter-spacing: -0.02em; }
    .swagger-ui .info .title small.version-stamp { background: #ff7f0b; }
    .swagger-ui .info .title small { background: #4c1f78; }
    .swagger-ui .info a { color: #4c1f78; }
    .swagger-ui .info .markdown p, .swagger-ui .info p { color: #5b5366; font-size: 15px; }
    .swagger-ui .scheme-container { background: #fff; box-shadow: none; border: 1px solid #e9e4ef; border-radius: 12px; margin: 0 0 20px; padding: 18px 0; }
    .swagger-ui .opblock-tag { color: #1d1626; border-bottom-color: #e9e4ef; }
    .swagger-ui .opblock { border-radius: 10px; box-shadow: none; }
    .swagger-ui .opblock .opblock-summary-method { border-radius: 6px; font-weight: 700; }
    .swagger-ui .opblock.opblock-get { background: rgba(76,31,120,.05); border-color: #4c1f78; }
    .swagger-ui .opblock.opblock-get .opblock-summary-method { background: #4c1f78; }
    .swagger-ui .opblock.opblock-get .opblock-summary { border-color: #4c1f78; }
    .swagger-ui .opblock.opblock-post { background: rgba(0,95,86,.05); border-color: #005f56; }
    .swagger-ui .opblock.opblock-post .opblock-summary-method { background: #005f56; }
    .swagger-ui .opblock.opblock-post .opblock-summary { border-color: #005f56; }
    .swagger-ui .opblock.opblock-put, .swagger-ui .opblock.opblock-patch { background: rgba(255,127,11,.06); border-color: #ff7f0b; }
    .swagger-ui .opblock.opblock-put .opblock-summary-method, .swagger-ui .opblock.opblock-patch .opblock-summary-method { background: #e06c00; }
    .swagger-ui .opblock.opblock-put .opblock-summary, .swagger-ui .opblock.opblock-patch .opblock-summary { border-color: #ff7f0b; }
    .swagger-ui .btn.authorize { color: #4c1f78; border-color: #4c1f78; border-radius: 8px; }
    .swagger-ui .btn.authorize svg { fill: #4c1f78; }
    .swagger-ui .btn.execute { background: #ff7f0b; border-color: #ff7f0b; border-radius: 8px; }
    .swagger-ui .btn { border-radius: 8px; }
    .swagger-ui section.models { border-radius: 12px; border-color: #e9e4ef; }
  `,
};
