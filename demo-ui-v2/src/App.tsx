import { useEffect } from "react";
import { useDemo } from "./store";
import { initSession } from "./session";
import { registerWebMcp } from "./webmcp";
import { Header } from "./components/Header";
import { CallBar } from "./components/CallBar";
import { Transcript } from "./components/Transcript";
import { CardRail } from "./components/CardRail";
import { ScenarioBar } from "./components/ScenarioBar";
import { OperatorDock } from "./components/OperatorDock";
import { FinalScreen } from "./components/FinalScreen";

export default function App() {
  const mode = useDemo((s) => s.mode);

  useEffect(() => {
    // Deep link — #operador abre direto no modo Operador (checklist/screenshots).
    if (location.hash === "#operador") useDemo.getState().set({ mode: "operador" });
    initSession();
    registerWebMcp();
  }, []);

  return (
    <div className="flex h-full flex-col">
      <Header />
      <CallBar />
      <main className="flex min-h-0 flex-1 gap-4 px-6 py-4">
        <Transcript />
        <CardRail />
      </main>
      <ScenarioBar />
      {mode === "operador" && <OperatorDock />}
      <FinalScreen />
    </div>
  );
}
