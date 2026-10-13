/*
 * portalnav.js  —  shared left navigation for the HomeCare web-resource portals.
 * Styled to match the code app's <Sidebar> (src/components/Sidebar.tsx +
 * .sidebar / .sidebar-link rules in theme.css): white card rail, muted links,
 * gold-gradient active item, Outfit headings, signed-in user footer, and a
 * collapse-to-icons toggle whose state is remembered in localStorage.
 *
 * ── SETUP ──────────────────────────────────────────────────────────────────
 * 1. Upload this file to the Homecare solution as a NEW web resource:
 *        Name:  hc_PortalNav          Type:  Script (JScript)
 *    then Publish.
 *
 * 2. Each portal HTML already carries (added once):
 *        <body data-portal="services">            <- that page's own key
 *        <script src="hc_PortalNav"></script>     <- in <head>
 *    The src is the web-resource NAME, not a file path: sibling web resources
 *    resolve relative to /WebResources/, so "hc_PortalNav" finds this file.
 *
 * 3. If a web-resource name in PAGES below is wrong, fix it here and re-publish
 *    this one file — every portal picks the change up automatically.
 * ──────────────────────────────────────────────────────────────────────────── */
(function () {
    "use strict";

    /* Web-resource NAME of every portal, in the order they appear in the rail.
       `key` must match the <body data-portal="..."> value on that page.
       Icons/labels mirror the code app's NAV_ITEMS. */
    var PAGES = [
        { key: "patient",  label: "Patients",          icon: "fa-hospital-user",        wr: "hc_PatientWeb" },
        { key: "nursing",  label: "Nursing Handover",  icon: "fa-clipboard-user",       wr: "hc_NursingHandoverWeb" },
        { key: "doctor",   label: "Doctor Follow-ups", icon: "fa-user-doctor",          wr: "hc_DoctorFollowupWeb" },
        { key: "alerts",   label: "Alerts",            icon: "fa-triangle-exclamation", wr: "hc_AlertsWeb" },
        { key: "vitals",   label: "Vitals",            icon: "fa-heart-pulse",          wr: "hc_VitalsWeb" },
        { key: "services", label: "Services",          icon: "fa-file-invoice-dollar",  wr: "hc_ServicesWeb" }
    ];

    var COLLAPSE_KEY = "homecare.portalNavCollapsed";
    var current = (document.body && document.body.getAttribute("data-portal")) || "";

    function xrm() {
        try { return (parent && parent.Xrm) ? parent.Xrm : (window.Xrm || null); }
        catch (e) { return window.Xrm || null; }
    }

    function currentUserName() {
        try {
            var s = xrm().Utility.getGlobalContext().userSettings;
            return s.userName || s.userId || "";
        } catch (e) { return ""; }
    }

    function initials(name) {
        var p = String(name || "").trim().split(/\s+/).filter(Boolean);
        if (!p.length) return "";
        return (p.length === 1 ? p[0].slice(0, 2) : p[0][0] + p[p.length - 1][0]).toUpperCase();
    }

    function readCollapsed() {
        try { return localStorage.getItem(COLLAPSE_KEY) === "1"; } catch (e) { return false; }
    }
    function writeCollapsed(v) {
        try { localStorage.setItem(COLLAPSE_KEY, v ? "1" : "0"); } catch (e) { /* private browsing */ }
    }

    // Swap the current content region for another web resource (target:1 = inline).
    function navigate(wr) {
        var X = xrm();
        if (X && X.Navigation && X.Navigation.navigateTo) {
            var p = X.Navigation.navigateTo({ pageType: "webresource", webresourceName: wr }, { target: 1 });
            if (p && p.catch) {
                p.catch(function (e) {
                    console.warn("navigateTo failed:", e);
                    if (X.Navigation.openWebResource) X.Navigation.openWebResource(wr);
                });
            }
        } else if (X && X.Navigation && X.Navigation.openWebResource) {
            X.Navigation.openWebResource(wr);
        } else {
            window.location.href = "/WebResources/" + wr;
        }
    }

    function buildStyle() {
        var s = document.createElement("style");
        s.id = "hc-pnav-style";
        s.textContent = [
            /* rail — mirrors theme.css .sidebar */
            ".hc-pnav{position:fixed;top:0;left:0;bottom:0;width:240px;z-index:9000;",
              "display:flex;flex-direction:column;gap:6px;padding:20px 14px;",
              "background:var(--card-bg,#fff);border-right:1px solid var(--border,#E8E0D3);",
              "box-shadow:var(--shadow-sm,0 1px 3px rgba(33,28,30,.06));",
              "overflow-y:auto;overflow-x:hidden;scrollbar-width:none;-ms-overflow-style:none;",
              "font-family:var(--sans,'Outfit',-apple-system,sans-serif);",
              "transition:width .2s cubic-bezier(.22,1,.36,1);}",
            ".hc-pnav::-webkit-scrollbar{display:none;}",
            ".hc-pnav *{box-sizing:border-box;}",

            /* header + brand — .sidebar-header / .sidebar-brand */
            ".hc-pnav-header{display:flex;align-items:center;justify-content:space-between;",
              "gap:6px;padding:6px 4px 18px;flex-shrink:0;}",
            ".hc-pnav-brand{display:flex;align-items:center;gap:10px;font-weight:800;font-size:16px;",
              "color:var(--text-main,#211C1E);min-width:0;}",
            ".hc-pnav-brand i{color:var(--primary,#A5845B);font-size:16px;flex-shrink:0;}",
            ".hc-pnav-brand span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",

            /* collapse toggle — .sidebar-collapse-btn */
            ".hc-pnav-collapse{background:none;border:1px solid var(--border,#E8E0D3);",
              "border-radius:var(--radius-sm,8px);color:var(--text-muted,#7A6F66);cursor:pointer;",
              "width:30px;height:30px;padding:0;display:flex;align-items:center;justify-content:center;",
              "flex-shrink:0;font-size:12px;}",
            ".hc-pnav-collapse:hover{background:var(--gold-50,#FBF8F5);color:var(--text-main,#211C1E);}",

            /* nav list + links — .sidebar-nav / .sidebar-link */
            ".hc-pnav-nav{display:flex;flex-direction:column;gap:4px;}",
            ".hc-pnav-item{display:flex;align-items:center;gap:12px;padding:12px 14px;",
              "border-radius:var(--radius-md,12px);font:inherit;font-size:14px;font-weight:600;",
              "color:var(--text-muted,#7A6F66);background:transparent;border:1px solid transparent;",
              "cursor:pointer;white-space:nowrap;justify-content:flex-start;text-align:left;width:100%;",
              "transition:background .15s,color .15s;}",
            ".hc-pnav-item i{width:18px;text-align:center;flex-shrink:0;}",
            ".hc-pnav-item:hover{background:var(--gold-50,#FBF8F5);color:var(--text-main,#211C1E);}",
            ".hc-pnav-item:active{transform:scale(.97);}",
            ".hc-pnav-item.active{background:var(--gold-gradient,linear-gradient(135deg,#A5845B,#F0C893));",
              "color:#fff;box-shadow:var(--shadow-sm,0 1px 3px rgba(33,28,30,.06));cursor:default;}",

            /* signed-in user footer — .sidebar-user */
            ".hc-pnav-user{display:flex;align-items:center;gap:10px;padding:10px;margin-top:auto;",
              "border-top:1px solid var(--border,#E8E0D3);flex-shrink:0;}",
            ".hc-pnav-avatar{width:34px;height:34px;border-radius:50%;flex-shrink:0;font-size:12px;",
              "font-weight:700;display:flex;align-items:center;justify-content:center;color:#fff;",
              "background:var(--gold-gradient,linear-gradient(135deg,#A5845B,#F0C893));}",
            ".hc-pnav-name{font-size:13px;font-weight:600;color:var(--text-main,#211C1E);",
              "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",

            /* content offset — rail width + a gutter so the page body never
               sits flush against the rail */
            "body{padding-left:264px !important;}",

            /* collapsed-to-icons state — .sidebar.collapsed */
            ".hc-pnav.is-collapsed{width:72px;}",
            ".hc-pnav.is-collapsed .hc-pnav-brand,",
            ".hc-pnav.is-collapsed .hc-pnav-item span,",
            ".hc-pnav.is-collapsed .hc-pnav-name{display:none;}",
            ".hc-pnav.is-collapsed .hc-pnav-header{justify-content:center;padding:2px 0 12px;}",
            ".hc-pnav.is-collapsed .hc-pnav-nav{gap:10px;}",
            ".hc-pnav.is-collapsed .hc-pnav-item{justify-content:center;padding:0;width:44px;height:44px;align-self:center;}",
            ".hc-pnav.is-collapsed .hc-pnav-user{justify-content:center;}",
            "body.hc-pnav-collapsed{padding-left:96px !important;}",

            /* narrow / inside the model-driven form iframe — fixed bottom tab bar,
               mirrors theme.css .bottom-navbar / .bottom-nav-link. 1024px, not
               900px: the MDA form iframe reports a wider viewport than it shows,
               so 900 never fires there. */
            "@media (max-width:1024px){",
              ".hc-pnav{position:fixed;top:auto;left:0;right:0;bottom:0;width:auto !important;height:auto;",
                "flex-direction:row;align-items:stretch;gap:0;margin:0;border-right:0;border-radius:0;",
                "padding:4px;padding-bottom:calc(4px + env(safe-area-inset-bottom,0px));",
                "border-top:1px solid var(--border,#E8E0D3);box-shadow:0 -2px 12px rgba(33,28,30,.07);overflow:visible;}",
              ".hc-pnav-header,.hc-pnav-user{display:none;}",
              ".hc-pnav-nav{flex-direction:row;flex:1;gap:0;overflow:hidden;}",
              ".hc-pnav-item,.hc-pnav.is-collapsed .hc-pnav-item{flex:1 1 0;min-width:0;flex-direction:column;",
                "align-self:auto;justify-content:center;gap:3px;width:auto;height:auto;padding:6px 2px;",
                "border-radius:0;background:transparent;color:var(--text-muted,#7A6F66);box-shadow:none;",
                "font-size:clamp(9px,2.6vw,11px);font-weight:600;line-height:1;}",
              ".hc-pnav-item span,.hc-pnav.is-collapsed .hc-pnav-item span{display:block;max-width:100%;",
                "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
              ".hc-pnav-item i{width:40px;height:26px;display:flex;align-items:center;justify-content:center;",
                "border-radius:999px;font-size:17px;transition:background-color .18s,color .18s;}",
              ".hc-pnav-item.active{background:transparent;color:var(--primary-dark,#2B160A);box-shadow:none;}",
              ".hc-pnav-item.active i{background:var(--gold-100,#F8E5CA);color:var(--primary-dark,#2B160A);}",
              ".hc-pnav-item:active{transform:none;}",
              ".hc-pnav-item:active i{transform:scale(.92);}",
              "body,body.hc-pnav-collapsed{padding-left:12px !important;",
                "padding-bottom:calc(62px + env(safe-area-inset-bottom,0px)) !important;}",
            "}"
        ].join("");
        return s;
    }

    function buildNav() {
        var nav = document.createElement("nav");
        nav.className = "hc-pnav" + (readCollapsed() ? " is-collapsed" : "");
        nav.setAttribute("aria-label", "HomeCare portals");

        var name = currentUserName();
        var items = PAGES.map(function (p) {
            var active = p.key === current ? " active" : "";
            return '<button type="button" class="hc-pnav-item' + active + '" data-wr="' + p.wr + '" title="' + p.label + '"' +
                   (active ? ' aria-current="page"' : '') + '>' +
                   '<i class="fa-solid ' + p.icon + '" aria-hidden="true"></i><span>' + p.label + '</span></button>';
        }).join("");

        nav.innerHTML =
            '<div class="hc-pnav-header">' +
                '<div class="hc-pnav-brand"><i class="fa-solid fa-house-medical" aria-hidden="true"></i><span>HomeCare</span></div>' +
                '<button type="button" class="hc-pnav-collapse" data-act="collapse" aria-label="Collapse navigation" title="Collapse">' +
                    '<i class="fa-solid fa-bars" aria-hidden="true"></i></button>' +
            '</div>' +
            '<div class="hc-pnav-nav">' + items + '</div>' +
            '<div class="hc-pnav-user" title="' + (name || "Signed-in specialist") + '">' +
                '<div class="hc-pnav-avatar">' + (initials(name) || '<i class="fa-solid fa-user"></i>') + '</div>' +
                '<span class="hc-pnav-name">' + (name || "Signed in") + '</span>' +
            '</div>';

        nav.addEventListener("click", function (e) {
            var t = e.target;
            var collapseBtn = t.closest ? t.closest('[data-act="collapse"]') : null;
            if (collapseBtn) {
                var now = !nav.classList.contains("is-collapsed");
                nav.classList.toggle("is-collapsed", now);
                document.body.classList.toggle("hc-pnav-collapsed", now);
                writeCollapsed(now);
                return;
            }
            var item = t.closest ? t.closest(".hc-pnav-item") : null;
            if (item && !item.classList.contains("active")) navigate(item.getAttribute("data-wr"));
        });
        return nav;
    }

    /* ── Stale-while-revalidate page snapshots ───────────────────────────────
       Vanilla port of the code app's src/lib/pageSnapshot.ts. A portal paints
       its previous results immediately from here while its normal fetch still
       runs in the background — the snapshot is NEVER used instead of a fetch,
       so the load sequence and the data shown after revalidation are unchanged.
       Exposed as window.hcReadSnapshot(key) / window.hcWriteSnapshot(key, val). */
    var SNAP_MEM = {};
    var SNAP_PREFIX = "hc:snap:";
    var SNAP_TTL_MS = 20 * 60 * 1000;      // older snapshots: ignored (still refetched)
    var SNAP_MAX_BYTES = 1800000;          // don't persist a page big enough to evict the rest

    function snapEncode(value) {
        return JSON.stringify({ at: Date.now(), data: value }, function (_k, v) {
            return (v instanceof Map) ? { __t: "Map", v: Array.from(v.entries()) } : v;
        });
    }
    function snapDecode(raw) {
        return JSON.parse(raw, function (_k, v) {
            return (v && typeof v === "object" && v.__t === "Map") ? new Map(v.v) : v;
        });
    }
    function hcReadSnapshot(key) {
        if (Object.prototype.hasOwnProperty.call(SNAP_MEM, key)) return SNAP_MEM[key];
        try {
            var raw = localStorage.getItem(SNAP_PREFIX + key);
            if (!raw) return undefined;
            var parsed = snapDecode(raw);
            if (!parsed || !parsed.at || Date.now() - parsed.at > SNAP_TTL_MS) {
                localStorage.removeItem(SNAP_PREFIX + key);
                return undefined;
            }
            SNAP_MEM[key] = parsed.data;
            return parsed.data;
        } catch (e) { return undefined; }
    }
    function hcWriteSnapshot(key, value) {
        SNAP_MEM[key] = value;
        try {
            var payload = snapEncode(value);
            if (payload.length > SNAP_MAX_BYTES) { localStorage.removeItem(SNAP_PREFIX + key); return; }
            localStorage.setItem(SNAP_PREFIX + key, payload);
        } catch (e) {
            // Quota exceeded / private mode: drop other snapshot keys and retry once.
            try {
                for (var i = localStorage.length - 1; i >= 0; i--) {
                    var k = localStorage.key(i);
                    if (k && k.indexOf(SNAP_PREFIX) === 0 && k !== SNAP_PREFIX + key) localStorage.removeItem(k);
                }
                localStorage.setItem(SNAP_PREFIX + key, snapEncode(value));
            } catch (e2) { /* give up on persistence; the in-memory copy still serves this session */ }
        }
    }
    function hcClearSnapshot(key) {
        delete SNAP_MEM[key];
        try { localStorage.removeItem(SNAP_PREFIX + key); } catch (e) { /* ignore */ }
    }
    window.hcReadSnapshot = hcReadSnapshot;
    window.hcWriteSnapshot = hcWriteSnapshot;
    window.hcClearSnapshot = hcClearSnapshot;

    function mount() {
        if (document.getElementById("hc-pnav-style")) return;   // already mounted
        current = current || (document.body.getAttribute("data-portal") || "");
        document.head.appendChild(buildStyle());
        if (readCollapsed()) document.body.classList.add("hc-pnav-collapsed");
        document.body.insertBefore(buildNav(), document.body.firstChild);
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
    else mount();
})();
