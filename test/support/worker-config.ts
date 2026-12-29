import { unstable_getDurableObjectClassNameToUseSQLiteMap, unstable_readConfig } from 'wrangler';

// Import only the deployment topology. Offline tests supply their own bindings
// and must never load local credentials or run the optional Web build.
const config = unstable_readConfig({ config: 'wrangler.jsonc' }, { useRedirectIfAvailable: false });
const sqlite = unstable_getDurableObjectClassNameToUseSQLiteMap(config.migrations, config.exports);
if (!config.main || !config.compatibility_date) throw new Error('Missing Worker entry point or compatibility date');

export const workerEntry = config.main;
export const workerRuntime = {
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    durableObjects: Object.fromEntries(config.durable_objects.bindings.map(({ name, class_name }) => [
        name, { className: class_name, useSQLite: sqlite.get(class_name) },
    ])),
};
