import * as app from "./app";
import * as core from "./core";
import * as activities from "./activities";
import * as content from "./content";
import * as finance from "./finance";
import * as shop from "./shop";
import * as logs from "./logs";
import * as platformCore from "../../modules/core/db/schema";
import * as financeLedger from "../../modules/finance/db/schema";
import * as people from "../../modules/hr/db/schema";
import * as studioSchema from "../../modules/studio/db/schema";
import * as pulseSchema from "../../modules/pulse/db/schema";

const schema = {
  ...app,
  ...core,
  ...activities,
  ...content,
  ...finance,
  ...shop,
  ...logs,
  ...platformCore,
  ...financeLedger,
  ...people,
  ...studioSchema,
  ...pulseSchema,
};

export default schema;
