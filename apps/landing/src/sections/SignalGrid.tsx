import { useEffect, useRef, useState } from "react";
import { motion, useInView, useReducedMotion } from "framer-motion";
import { Sparkline, Verdict } from "./EkoDashboard";
import { useRadarPreview, pickThree } from "../lib/liveRadar";
import SignalCells from "./SignalCells";
import { useIntroCovered } from "../intro-state";
import ekoMark from "../assets/eko-mark.svg";
import "./signal-grid.css";

const WIDTH = 1545,
  HEIGHT = 922;
const columns = [
  0, 117, 243, 369, 495, 622, 748, 873, 1000, 1126, 1252, 1378, 1545,
];
const rows = [0, 114.5, 229, 343.5, 458, 572.5, 687, 801.5, 922];
const blocked = [{ x: 510, y: 220, w: 510, h: 450 }];
const annotations = [
  ["WALLET", 218, 103],
  ["FLOW", 733, 103],
  ["LIQUIDITY", 1100, 103],
  ["EKO", 1495, 103],
  ["CONTEXT", 353, 217],
  ["RISK", 988, 217],
  ["SENSES", 1362, 217],
  ["EXIT COST", 344, 561],
  ["TRACE", 102, 677],
  ["GUARD", 1235, 677],
  ["SIGNAL", 723, 790],
  ["EVIDENCE", 1111, 790],
] as const;
function Inspector() {
  const view = useRadarPreview(), choices = pickThree(view.coins, view.live);
  const [address, setAddress] = useState<string | null>(null);
  const coin = choices.find((p) => p.address === address) ?? choices[0];
  return (
    <div className="sg-inspector">
      <h2>Follow the evidence.</h2>
      <div className="sg-reading">
        <div className="sg-reading-label">
          <span>01 / MARKET READING</span>
          <span>{view.live ? "LIVE" : "SAMPLE"}</span>
        </div>
        <div className="sg-token">
          <label>
            <span className="sr-only">{view.live ? "Inspect a live token" : "Inspect a sample token"}</span>
            <select
              aria-label={view.live ? "Inspect a live token" : "Inspect a sample token"}
              value={coin.address}
              onChange={(event) => setAddress(event.target.value)}
            >
              {choices.map((p) => (
                <option key={p.address} value={p.address}>
                  ${p.symbol}
                </option>
              ))}
            </select>
            <small>{coin.name}</small>
          </label>
          <div>
            <Sparkline values={coin.series} />
            <span>
              {coin.change1h > 0 ? "+" : ""}
              {coin.change1h.toFixed(1)}% <small>/ 1H</small>
            </span>
          </div>
        </div>
      </div>
      <div className="sg-echo-mark" aria-hidden="true">
        <img src={ekoMark} alt="" loading="lazy" decoding="async" />
      </div>
      <div className="sg-verdict" aria-live="polite">
        <div className="sg-verdict-top">
          <div>
            <small>02 / SIGNAL CONTEXT</small>
            <strong>
              {coin.score ?? "—"}
              <span>/100</span>
            </strong>
          </div>
          <Verdict value={coin.verdict} />
        </div>
        <p>{coin.summary}</p>
        <div className="sg-metrics">
          <span>
            {view.live ? "BUYS 1H" : "AGENT FLOW"}{" "}
            <b>
              {coin.flowPct === null ? "—" : `${coin.flowPct}%`}
              {!view.live && <>{" "}<small>Beta</small></>}
            </b>
          </span>
          <span>
            EXIT AT $1K{" "}
            <b>
              {coin.exit1k === null ? "Blocked" : `${coin.exit1k < 10 ? coin.exit1k.toFixed(1) : Math.round(coin.exit1k)}%`}
            </b>
          </span>
        </div>
      </div>
      <a className="sg-open" href={`/coin/${coin.address}`}>
        Open the evidence <span>↗</span>
      </a>
      <p className="sg-note">
        {view.live ? "Live reading" : "Sample snapshot"} · A signal is context, not certainty.
      </p>
    </div>
  );
}

/** Reference grid composition (00:17–00:28) with an EKO evidence inspector.
 * The local field video is new EKO artwork, not the unavailable DISCOVER source. */
export default function SignalGrid() {
  const frame = useRef<HTMLElement>(null),
    video = useRef<HTMLVideoElement>(null);
  const [scale, setScale] = useState(1),
    [paused, setPaused] = useState(false);
  const reduced = useReducedMotion();
  const inView = useInView(frame, { amount: 0.15 });
  const nearSection = useInView(frame, { once: true, margin: "200px 0px" });
  const covered = useIntroCovered();
  const loadMedia = nearSection && !covered;
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const resize = new ResizeObserver(([entry]) =>
      setScale(entry.contentRect.width / WIDTH),
    );
    resize.observe(el);
    return () => resize.disconnect();
  }, []);
  useEffect(() => {
    const el = video.current;
    if (!el) return;
    // Held while the opening animation covers the page: nobody sees it, and it is the page's heaviest download.
    if (inView && loadMedia && !paused && !reduced) void el.play().catch(() => {});
    else el.pause();
  }, [inView, loadMedia, paused, reduced]);
  return (
    <section
      id="discover"
      ref={frame}
      className="signal-grid"
      data-load-media={loadMedia || undefined}
      aria-label="Explore how an EKO signal forms"
    >
      <div
        className="sg-scene"
        style={{ width: WIDTH, height: HEIGHT, transform: `scale(${scale})` }}
      >
        <div className="sg-video-field" aria-hidden="true">
          <video
            ref={video}
            muted
            loop
            playsInline
            preload="none"
            poster={loadMedia ? `${import.meta.env.BASE_URL}media/eko-signal-field.webp` : undefined}
            src={loadMedia && !reduced ? `${import.meta.env.BASE_URL}media/eko-signal-field.mp4` : undefined}
          />
          <div className="sg-video-vignette" />
        </div>
        <div className="sg-grid-art" aria-hidden="true">
          {!reduced && !paused && (
            <SignalCells
              colEdges={columns}
              rowEdges={rows}
              width={WIDTH}
              height={HEIGHT}
              blocked={blocked}
            />
          )}
          {columns.slice(1, -1).map((x, i) => (
            <motion.i
              key={x}
              className="sg-vline"
              style={{ left: x }}
              initial={{ scaleY: 0 }}
              whileInView={{ scaleY: 1 }}
              viewport={{ once: true }}
              transition={{ duration: 0.6, delay: i * 0.04 }}
            />
          ))}
          {rows.map((y, i) => (
            <motion.i
              key={y}
              className="sg-hline"
              style={{ top: y }}
              initial={{ scaleX: 0 }}
              whileInView={{ scaleX: 1 }}
              viewport={{ once: true }}
              transition={{ duration: 0.6, delay: i * 0.04 }}
            />
          ))}
          {annotations.map(([label, x, y]) => (
            <span
              className="sg-annotation"
              key={`${label}-${x}`}
              style={{ left: x, top: y }}
            >
              {label}
            </span>
          ))}
          {[
            { x: 370, y: 1 },
            { x: 1127, y: 230 },
            { x: 244, y: 688 },
            { x: 1379, y: 803 },
          ].map((p, i) => (
            <div
              className="sg-symbol-tile"
              style={{ left: p.x, top: p.y, transform: `rotate(${i * 90}deg)` }}
              key={i}
            >
              <img src={ekoMark} alt="" loading="lazy" decoding="async" />
            </div>
          ))}
        </div>
        <div className="sg-side-label sg-left" aria-hidden="true">
          <span>→</span> ACTIVITY
        </div>
        <div className="sg-side-label sg-right" aria-hidden="true">
          SIGNAL <span>←</span>
        </div>
        <div className="sg-center">
          <Inspector />
        </div>
      </div>
      <div className="sg-mobile">
        <Inspector />
      </div>
      <div className="sg-foot">
        <span>EKO / SIGNAL DISCOVERY</span>
        <button
          type="button"
          aria-pressed={paused || !!reduced}
          onClick={() => setPaused((p) => !p)}
          disabled={!!reduced}
        >
          {paused || reduced ? "Ⅱ Motion paused" : "Ⅱ Pause motion"}
        </button>
      </div>
    </section>
  );
}
