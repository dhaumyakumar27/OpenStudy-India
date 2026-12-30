// CAForge public browser config — NEVER put secret keys here!
// Leave blank for local preview mode (browse full Library, Patterns, Guide & test checkout UI).
// See ../SETUP_KEYS_AND_DEPLOY.md for exact setup instructions.
window.CAFORGE_CONFIG = {
  SITE_NAME: "CAForge",
  SUPPORT_EMAIL: "support@your-domain.com",
  SUPABASE_URL: "",        // e.g. "https://xxxxx.supabase.co"
  SUPABASE_ANON_KEY: "",   // public anon key from Supabase Settings -> API
  WORKER_URL: "",          // e.g. "https://caforge-api.<subdomain>.workers.dev"
  RAZORPAY_KEY_ID: "",     // public key id ONLY (rzp_test_... or rzp_live_...) — NEVER key_secret!
  // Set true when previewing locally via python server from CA/ root so local PDFs can load too
  PREFER_LOCAL_PDFS: false
};
