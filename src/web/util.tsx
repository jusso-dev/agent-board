import { useEffect, useState } from "react";

export function initials(actor: string): string {
	const name = actor.replace(/^(user|agent|group):/, "").split("@")[0] ?? "";
	return name.slice(0, 2).toUpperCase();
}

export function shortActor(actor: string): string {
	return actor.replace(/^user:/, "").replace(/^agent:/, "");
}

export function Who({ actor }: { actor: string }) {
	const agent = actor.startsWith("agent:");
	return (
		<span className="who" title={actor}>
			<span className={`avatar${agent ? " agent" : ""}`}>{initials(actor)}</span>
			{shortActor(actor)}
		</span>
	);
}

export function ago(ts: number, now = Date.now()): string {
	const s = Math.round((now - ts) / 1000);
	if (s < 5) return "just now";
	if (s < 60) return `${s}s ago`;
	if (s < 3600) return `${Math.floor(s / 60)}m ago`;
	if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
	return new Date(ts).toLocaleDateString();
}

export function clock(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Re-render every second, for lease countdowns. */
export function useNow(intervalMs = 1000): number {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		const t = setInterval(() => setNow(Date.now()), intervalMs);
		return () => clearInterval(t);
	}, [intervalMs]);
	return now;
}
