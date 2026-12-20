/**
 * Public browser configuration for the Supabase-backed SAUNz POS.
 * This key is a PUBLISHABLE key intended for browser code.
 * NEVER put a service_role/secret key or a database password in this file.
 */
window.SAUNZ_SUPABASE_CONFIG = Object.freeze({
  url: 'https://dsuvycmxnpetqvbngins.supabase.co',
  publishableKey: 'sb_publishable_isWoXiV2MTyoDRui049RVA_z5auUPB9',
  // Live SQL schema/operations RPCs are installed in the project. The root URL now opens
  // the staff sign-in screen; ?local=1 still forces the offline/demo prototype.
  cloudByDefault: true
});
