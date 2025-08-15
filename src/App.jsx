import React, { useEffect, useMemo, useRef, useState } from "react";

// YTS New Uploads Watcher — Single-file React app (no backend)
// - Browse newest uploads
// - Subscribe by Movie Title or IMDb ID (tt...)
// - Optional alerts for "major" movies (IMDb ≥ 7 and 1080p/2160p)
// - Polling interval & filters configurable
// - Preferences saved to localStorage
// - Magnet links generated from torrent hash

const API = {
  list: "https://yts.mx/api/v2/list_movies.json",
  details: "https://yts.mx/api/v2/movie_details.json",
};

const RECOMMENDED_TRACKERS = [
  "udp://open.demonii.com:1337/announce",
  "udp://tracker.openbittorrent.com:80",
  "udp://tracker.coppersurfer.tk:6969",
  "udp://glotorrents.pw:6969/announce",
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://torrent.gresille.org:80/announce",
  "udp://p4p.arenabg.com:1337",
  "udp://tracker.leechers-paradise.org:6969",
];

function buildMagnet(torrentHash, title, trackers = RECOMMENDED_TRACKERS) {
  const base = `magnet:?xt=urn:btih:${torrentHash}&dn=${encodeURIComponent(
    title
  )}`;
  const tr = trackers.map((t) => `&tr=${encodeURIComponent(t)}`).join("");
  return base + tr;
}

function hasMajorQuality(torrents = []) {
  return torrents?.some((t) => /^(1080p|2160p)/i.test(t.quality));
}

function qualifiesAsMajor(movie) {
  return (movie?.rating ?? 0) >= 7 && hasMajorQuality(movie?.torrents);
}

function bestQuality(m) {
  const pref = ["2160p", "1080p", "720p", "480p"]; // pick highest available
  const t = m?.torrents || [];
  for (const q of pref) {
    const found = t.find((x) => x.quality === q);
    if (found) return found;
  }
  return t[0];
}

function useNotifications() {
  const [permission, setPermission] = useState(
    typeof Notification !== "undefined" ? Notification.permission : "default"
  );

  useEffect(() => {
    if (typeof Notification === "undefined") return;
    const p = Notification.permission;
    if (p === "default") {
      Notification.requestPermission().then((perm) => setPermission(perm));
    } else {
      setPermission(p);
    }
  }, []);

  const notify = (title, options) => {
    if (typeof Notification === "undefined") return null;
    if (permission !== "granted") return null;
    try {
      return new Notification(title, options);
    } catch (e) {
      console.debug("Notification error", e);
      return null;
    }
  };

  return { permission, notify };
}

function useLocalStorage(key, initial) {
  const [state, setState] = useState(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : initial;
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(state));
    } catch {}
  }, [key, state]);
  return [state, setState];
}

const defaultSettings = { pollMs: 5 * 60 * 1000, limit: 20 };

export default function App() {
  const { permission, notify } = useNotifications();

  const [settings, setSettings] = useLocalStorage(
    "yts_settings",
    defaultSettings
  );
  const [subs, setSubs] = useLocalStorage("yts_subscriptions", /** @type {Array<Subscription>} */ ([]));
  const [majorAlertOn, setMajorAlertOn] = useLocalStorage("yts_majorAlert", true);
  const [latest, setLatest] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [quality, setQuality] = useState("All");
  const [minRating, setMinRating] = useState(0);

  const lastSeenIdsRef = useRef(
    new Set(JSON.parse(localStorage.getItem("yts_seen_ids") || "[]"))
  );

  useEffect(() => {
    localStorage.setItem(
      "yts_seen_ids",
      JSON.stringify([...lastSeenIdsRef.current])
    );
  }, [latest]);

  // Poller
  useEffect(() => {
    let timer = null;
    const tick = async () => {
      await fetchLatest({
        limit: settings.limit,
        page: 1,
        sort_by: "date_added",
        order_by: "desc",
        quality: quality === "All" ? undefined : quality,
        minimum_rating: minRating || undefined,
        query_term: query || undefined,
      });
    };
    tick();
    timer = setInterval(tick, settings.pollMs);
    return () => clearInterval(timer);
  }, [settings.pollMs, settings.limit, quality, minRating, query]);

  async function fetchLatest(params) {
    setLoading(true);
    setError("");
    try {
      const url = new URL(API.list);
      url.searchParams.set("limit", String(params.limit ?? 20));
      url.searchParams.set("page", String(params.page ?? 1));
      url.searchParams.set("sort_by", params.sort_by ?? "date_added");
      url.searchParams.set("order_by", params.order_by ?? "desc");
      if (params.quality) url.searchParams.set("quality", params.quality);
      if (params.minimum_rating != null)
        url.searchParams.set("minimum_rating", String(params.minimum_rating));
      if (params.query_term) url.searchParams.set("query_term", params.query_term);

      const res = await fetch(url.toString());
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json.status !== "ok") throw new Error(json.status_message || "API error");
      const movies = json?.data?.movies ?? [];
      setLatest(movies);
      handleAlerts(movies);
    } catch (e) {
      console.error(e);
      setError(e?.message ? String(e.message) : String(e));
    } finally {
      setLoading(false);
    }
  }

  function handleAlerts(movies) {
    const seen = lastSeenIdsRef.current;
    const newOnes = movies.filter((m) => !seen.has(m.id));

    // Major movie alert rule
    if (majorAlertOn) {
      for (const m of newOnes) {
        if (qualifiesAsMajor(m)) {
          notify(`New major movie: ${m.title} (${m.year})`, {
            body: `IMDb ${m.rating} — ${(m.torrents || [])
              .map((t) => t.quality)
              .join(", ") || "torrents"}`,
            icon: m.medium_cover_image || m.small_cover_image,
          });
        }
      }
    }

    // Specific subscriptions
    const updatedSubs = subs.map((sub) => ({ ...sub }));
    for (const sub of updatedSubs) {
      const found = movies.find((m) => matchesSubscription(m, sub));
      const already = sub.lastAlertedIds?.includes(found?.id);
      if (found && !already) {
        notify(`Your movie is up: ${found.title} (${found.year})`, {
          body: `Best available: ${bestQuality(found)?.quality || "n/a"}`,
          icon: found.medium_cover_image || found.small_cover_image,
        });
        sub.lastAlertedIds = [...(sub.lastAlertedIds || []), found.id];
      }
    }
    if (JSON.stringify(updatedSubs) !== JSON.stringify(subs)) {
      setSubs(updatedSubs);
    }

    // Mark as seen after processing
    for (const m of newOnes) seen.add(m.id);
  }

  function matchesSubscription(movie, sub) {
    if (!movie || !sub) return false;
    if (sub.type === "imdb") {
      return movie.imdb_code?.toLowerCase() === sub.value.toLowerCase();
    }
    // title match (case-insensitive, partial contains)
    return movie.title?.toLowerCase().includes(sub.value.toLowerCase());
  }

  function addSubscription(raw) {
    const trimmed = (raw || "").trim();
    if (!trimmed) return;
    const isImdb = /^tt\d+$/i.test(trimmed);
    const id = (typeof crypto !== "undefined" && crypto.randomUUID)
      ? crypto.randomUUID()
      : `sub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const sub = /** @type {Subscription} */ ({
      id,
      createdAt: Date.now(),
      type: isImdb ? "imdb" : "title",
      value: trimmed,
      lastAlertedIds: [],
    });
    setSubs([sub, ...subs]);
  }

  function removeSubscription(id) {
    setSubs(subs.filter((s) => s.id !== id));
  }

  function clearSeen() {
    lastSeenIdsRef.current = new Set();
    localStorage.setItem("yts_seen_ids", "[]");
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-10 backdrop-blur bg-slate-950/70 border-b border-slate-800">
        <div className="max-w-6xl mx-auto px-4 py-4 flex flex-wrap gap-3 items-center justify-between">
          <h1 className="text-2xl md:text-3xl font-semibold tracking-tight">YTS New Uploads Watcher</h1>
          <div className="flex items-center gap-3 text-sm">
            <span className={`px-2 py-1 rounded-full ${permission === "granted" ? "bg-emerald-900/40 text-emerald-300" : "bg-yellow-900/40 text-yellow-300"}`}>
              Notifications: {permission}
            </span>
            <button onClick={clearSeen} className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700">Reset Seen</button>
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 py-6 space-y-6">
        {/* Controls */}
        <section className="grid md:grid-cols-2 gap-4">
          <div className="p-4 rounded-2xl bg-slate-900 border border-slate-800">
            <h2 className="text-lg font-medium mb-3">Browse latest uploads</h2>
            <div className="grid sm:grid-cols-2 gap-3">
              <label className="flex flex-col gap-1 text-sm">
                <span>Search (title / person / IMDb)</span>
                <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="e.g. Dune, tt1160419, Tom Cruise" className="px-3 py-2 rounded-lg bg-slate-800 border border-slate-700 outline-none" />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span>Quality</span>
                <select value={quality} onChange={(e) => setQuality(e.target.value)} className="px-3 py-2 rounded-lg bg-slate-800 border border-slate-700">
                  {[
                    "All",
                    "480p",
                    "720p",
                    "1080p",
                    "1080p.x265",
                    "2160p",
                    "3D",
                  ].map((q) => (
                    <option key={q} value={q}>{q}</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span>Min IMDb rating</span>
                <input type="number" min={0} max={9} value={minRating} onChange={(e) => setMinRating(Number(e.target.value))} className="px-3 py-2 rounded-lg bg-slate-800 border border-slate-700" />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span>Page size</span>
                <input type="number" min={1} max={50} value={settings.limit} onChange={(e) => setSettings({ ...settings, limit: Math.min(50, Math.max(1, Number(e.target.value))) })} className="px-3 py-2 rounded-lg bg-slate-800 border border-slate-700" />
              </label>
              <label className="flex flex-col gap-1 text-sm sm:col-span-2">
                <span>Polling interval (minutes)</span>
                <input type="number" min={1} max={120} value={Math.round(settings.pollMs / 60000)} onChange={(e) => setSettings({ ...settings, pollMs: Math.min(120, Math.max(1, Number(e.target.value))) * 60000 })} className="px-3 py-2 rounded-lg bg-slate-800 border border-slate-700" />
              </label>
              <div className="flex items-center gap-2 sm:col-span-2">
                <input id="majorAlert" type="checkbox" checked={majorAlertOn} onChange={(e) => setMajorAlertOn(e.target.checked)} />
                <label htmlFor="majorAlert" className="text-sm">Alert me when any <span className="font-semibold">major</span> movie appears (IMDb ≥ 7 and 1080p/2160p).</label>
              </div>
            </div>
          </div>

          <div className="p-4 rounded-2xl bg-slate-900 border border-slate-800">
            <h2 className="text-lg font-medium mb-3">Subscriptions (get alerted)</h2>
            <SubscribeBox onAdd={addSubscription} />
            <ul className="mt-3 divide-y divide-slate-800">
              {subs.length === 0 && (
                <li className="text-sm text-slate-400 py-2">No subscriptions yet. Add a movie title like <em>"Dune Part Two"</em> or an IMDb ID like <code>tt1160419</code>.</li>
              )}
              {subs.map((s) => (
                <li key={s.id} className="py-2 flex items-center justify-between">
                  <div>
                    <div className="text-sm font-medium">{s.type === "imdb" ? `IMDb: ${s.value}` : s.value}</div>
                    <div className="text-xs text-slate-400">Created {new Date(s.createdAt).toLocaleString()}</div>
                  </div>
                  <div className="flex items-center gap-2 text-sm">
                    <span className="px-2 py-0.5 rounded bg-slate-800 border border-slate-700">Alerts: {s.lastAlertedIds?.length || 0}</span>
                    <button className="px-2.5 py-1 rounded-lg bg-rose-900/40 border border-rose-800 hover:bg-rose-800/50" onClick={() => removeSubscription(s.id)}>Remove</button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* Results */}
        <section className="">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-lg font-medium">Latest results</h2>
            {loading ? <div className="text-xs text-slate-400">Loading…</div> : null}
          </div>
          {error && (
            <div className="p-3 mb-4 rounded-lg bg-rose-950 border border-rose-900 text-rose-200 text-sm">
              {error}
            </div>
          )}

          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {latest.map((m) => (
              <MovieCard key={m.id} movie={m} />
            ))}
          </div>
        </section>

        <footer className="py-6 text-xs text-slate-500">
          <p>
            Data: YTS API (<a className="underline" href="https://yts.mx/api" target="_blank" rel="noreferrer">docs</a>). This demo simply polls public endpoints on your device and stores preferences in your browser.
          </p>
        </footer>
      </main>
    </div>
  );
}

function SubscribeBox({ onAdd }) {
  const [text, setText] = useState("");
  return (
    <div className="flex gap-2">
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Movie title or IMDb ID (e.g. tt0133093)"
        className="flex-1 px-3 py-2 rounded-lg bg-slate-800 border border-slate-700 outline-none"
      />
      <button
        className="px-3 py-2 rounded-lg bg-emerald-800 hover:bg-emerald-700"
        onClick={() => {
          onAdd?.(text);
          setText("");
        }}
      >Add</button>
    </div>
  );
}

function MovieCard({ movie }) {
  const [expanded, setExpanded] = useState(false);
  const best = useMemo(() => bestQuality(movie), [movie]);
  return (
    <div className="rounded-2xl overflow-hidden bg-slate-900 border border-slate-800">
      <div className="flex gap-3 p-3">
        <img src={movie.medium_cover_image} alt={movie.title} className="w-20 h-28 object-cover rounded-lg" />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="font-semibold truncate" title={movie.title}>{movie.title} <span className="text-slate-400 font-normal">({movie.year})</span></h3>
            {qualifiesAsMajor(movie) && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-900/40 border border-amber-700 text-amber-300">MAJOR</span>
            )}
          </div>
          <div className="text-xs text-slate-400">IMDb {movie.rating ?? "-"} · {movie.genres?.slice(0,3).join(" • ")}</div>
          {best && (
            <div className="mt-1">
              <a
                href={buildMagnet(best.hash, `${movie.title} ${best.quality}`)}
                className="text-xs underline"
                title="Magnet link for best available quality"
              >Magnet (best: {best.quality})</a>
            </div>
          )}
        </div>
      </div>

      {movie.torrents?.length ? (
        <div className="px-3 pb-3">
          <button className="text-xs underline" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "Hide" : "Show"} all torrents
          </button>
          {expanded && (
            <div className="mt-2 grid grid-cols-1 gap-2">
              {movie.torrents.map((t, i) => (
                <div key={i} className="flex items-center justify-between gap-3 text-xs bg-slate-800/60 border border-slate-700 rounded-lg p-2">
                  <div className="flex items-center gap-2">
                    <span className="px-2 py-0.5 rounded bg-slate-700/70">{t.quality}</span>
                    <span>{t.type?.toUpperCase?.() || t.type}</span>
                    {t.size && <span className="text-slate-400">· {t.size}</span>}
                    {(t.date_uploaded_unix || t.date_uploaded) && (
                      <span className="text-slate-500">
                        · {t.date_uploaded_unix ? new Date(t.date_uploaded_unix * 1000).toLocaleString() : (new Date(t.date_uploaded).toLocaleString?.() || t.date_uploaded)}
                      </span>
                    )}
                  </div>
                  <a href={buildMagnet(t.hash, `${movie.title} ${t.quality}`)} className="underline">Magnet</a>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * @typedef Subscription
 * @property {string} id
 * @property {number} createdAt
 * @property {"title"|"imdb"} type
 * @property {string} value
 * @property {number[]} [lastAlertedIds]
 */
