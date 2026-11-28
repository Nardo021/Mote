/** Isolated native gateway candidate; not selected by current deployed config. */
import { createNativeBetaGateway } from "./nativeBetaGateway.js";
export { NativeBetaQuota } from "./nativeBetaQuotaObject.js";
export default { fetch: createNativeBetaGateway() };
