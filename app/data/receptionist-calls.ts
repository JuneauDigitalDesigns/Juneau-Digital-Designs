/**
 * Three example calls: the caller's line is an example, the receptionist's is its real script's.
 * Approved word for word on /ai-receptionist (round 3, 24 Nov 2026). /ai-receptionist shows all
 * three side by side; the homepage's receptionist teaser plays them one after another (Xander,
 * 5 Dec 2026). No line names a trade.
 */
export interface ExampleCall {
    of: string;
    caller: string;
    receptionist: string;
    bars: number;
    phoneCut?: boolean;
}

export const RECEPTIONIST_CALLS: ExampleCall[] = [
    {
        of: "A price question",
        caller: "Can you give me a rough idea what this would cost?",
        receptionist: "I don't have pricing in front of me. The team will go over everything with you before any work starts.",
        bars: 7,
    },
    {
        of: "A scheduling question",
        caller: "We're hosting on Saturday. Can you get someone out tomorrow?",
        receptionist: "I don't have the schedule in front of me, but someone from the team will reach out shortly and get that locked in for you.",
        bars: 5,
        phoneCut: true,
    },
    {
        of: "Any call",
        caller: "Wait, am I talking to a real person?",
        receptionist: "I'm actually a virtual assistant. I work with the team to make sure your request gets to the right person fast.",
        bars: 5,
    },
];
