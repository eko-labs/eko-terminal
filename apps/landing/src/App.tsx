import Hero from "./sections/Hero";
import CTA from "./sections/CTA";
import { MotionConfig } from "framer-motion";
import { Footer } from "./sections/EkoSections";
import FlightRecorder from "./sections/FlightRecorder";
import Roadmap from "./sections/Roadmap";
import { Senses, Harness, LoopLab } from "./sections/ProductScenes";
import SignalGrid from "./sections/SignalGrid";
import EkoBento from "./sections/EkoBento";
import IntroGate from "./IntroGate";
import FAQ from "./sections/FAQ";
import TokenBar from "./sections/TokenBar";
import RadarCaption from "./sections/RadarCaption";
import "./eko.css";

function Landing() {
  return (
    <div className="eko-marketing" id="top">
      <a className="skip-link" href="#senses">
        Skip to signal discovery
      </a>
      <TokenBar />
      <main>
        <Hero />
        <RadarCaption link />
        <SignalGrid />
        <Senses />
        <Harness />
        <LoopLab />
        <FlightRecorder />
        <Roadmap />
        <div id="mission-control">
          <EkoBento />
        </div>
        <FAQ />
        <div id="explore" className="eko-closing">
          <CTA />
          <RadarCaption />
        </div>
      </main>
      <Footer />
    </div>
  );
}

function App() {
  if (typeof window !== "undefined" && /^#\/(scan|coin|radar|pairs|scoreboard|feed)\b/i.test(window.location.hash)) {
    window.location.replace(window.location.hash.slice(1));
    return null;
  }
  return (
    <MotionConfig reducedMotion="user">
      <IntroGate>
        <Landing />
      </IntroGate>
    </MotionConfig>
  );
}

export default App;
