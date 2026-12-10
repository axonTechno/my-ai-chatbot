/* AXON first-party analytics. Uses a random local visitor ID; no GPS or fingerprinting. */
(() => {
  "use strict";
  const endpoint = "https://axon-api-staging.axontechno.workers.dev/analytics/track";
  const visitorKey = "axon_analytics_visitor_v1";
  let visitorId = "";
  try {
    visitorId = localStorage.getItem(visitorKey) || "";
    if (!/^[a-zA-Z0-9-]{20,80}$/.test(visitorId)) {
      visitorId = typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : "v-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
      localStorage.setItem(visitorKey, visitorId);
    }
  } catch {
    return;
  }

  const params = new URLSearchParams(location.search);
  const campaign = params.get("utm_source");
  let source = "Direct";
  if (campaign) {
    source = "UTM: " + campaign.slice(0, 65);
  } else if (document.referrer) {
    try {
      const referrer = new URL(document.referrer);
      if (referrer.origin !== location.origin) source = referrer.hostname.slice(0, 75);
    } catch {}
  }

  const track = () => {
    if (document.visibilityState === "hidden") return;
    fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ visitor_id: visitorId, source }),
      keepalive: true,
      credentials: "omit"
    }).catch(() => {});
  };

  track();
  window.setInterval(track, 180000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") track();
  });
})();