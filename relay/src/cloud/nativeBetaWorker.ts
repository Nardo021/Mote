/** Isolated candidate entrypoint. No active Wrangler config points here.
 * Native HTTP policy is code-selected, not a client header or env toggle.
 * Pair this entrypoint only with candidate NativeBetaCloudTenant in local tests.
 * Do NOT deploy: native ingress quotas, operator provisioning and workerd 101
 * verification are not complete. The original cloudWorker.ts is unchanged.
 */
import { createCloudStagingHandler } from "./stagingWorker.js";
export { NativeBetaCloudTenant } from "./tenantDurableObject.js";
export default { fetch: createCloudStagingHandler({nativeBetaFull:true}) };
