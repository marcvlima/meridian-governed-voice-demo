import { useEffect, useRef } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useDemo } from "../store";

export function Transcript() {
  const transcript = useDemo((s) => s.transcript);
  const activity = useDemo((s) => s.activity);
  const persona = useDemo((s) => s.persona);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    boxRef.current?.scrollTo({ top: boxRef.current.scrollHeight, behavior: "smooth" });
  }, [transcript.length, activity]);

  const clientName = persona?.requires_alias ? (persona.alias ?? "Cliente") : (persona?.display_name ?? "Cliente");

  return (
    <section className="flex min-h-0 flex-1 flex-col rounded-xl border border-hairline bg-deep/60">
      <h2 className="border-b border-hairline px-5 py-3 font-mono text-[11px] uppercase tracking-[0.16em] text-alabaster/50">
        Conversa
      </h2>
      <div ref={boxRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-4" data-testid="transcript">
        {transcript.length === 0 && (
          <p className="mt-10 text-center font-display text-xl italic text-alabaster/30">
            A linha está em silêncio.
          </p>
        )}
        <AnimatePresence initial={false}>
          {transcript.map((row) => {
            const isClient = row.speaker === "client";
            const kindCls =
              row.kind === "verdict"
                ? "border-l-2 border-l-brass/60 pl-3 font-mono text-xs"
                : row.kind === "filler"
                  ? "italic text-alabaster/45"
                  : row.kind === "offer"
                    ? "text-brass"
                    : "";
            return (
              <motion.div
                key={row.id}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.25 }}
                className={`mb-4 max-w-[78%] ${isClient ? "ml-auto text-right" : ""}`}
              >
                <div className="mb-1 font-mono text-[10px] uppercase tracking-wider text-alabaster/40">
                  {isClient ? clientName : "Meridian"}
                </div>
                <div className={`text-[15px] leading-relaxed text-alabaster/90 ${kindCls}`}>
                  {row.text}
                </div>
              </motion.div>
            );
          })}
        </AnimatePresence>
        {activity && (
          <div className="mb-2 flex items-center gap-2 font-mono text-xs text-brass/80">
            <span className="audit-live-dot" />
            {activity}
          </div>
        )}
      </div>
    </section>
  );
}
