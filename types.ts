export interface Charity {
    id: string;
    name: string;
    mission: string;
    website: string;
    category: string | null;
    imageUrl: string | null;
    /** The website domain this charity has proved it controls. */
    verifiedDomain: string | null;
}

export interface AppConfig {
    rail: string;
    /** Set when donors can top up by pasting Cashu ecash from this mint. */
    ecash: { mint: string } | null;
    maxDonationCents: number;
    dailyCapCents: number;
    /** A charity is paid once its unpaid swipes add up to this. */
    payoutMinCents: number;
    /** Kept back from each payout to pay the mint's Lightning fees: basis points, with a floor in sats. */
    payoutFeeBps: number;
    payoutFeeMinSats: number;
    minTopupCents: number;
    maxTopupCents: number;
    /** Set on a demo server: the charities are fictional and the ecash is worth nothing. */
    demo: { faucet: boolean } | null;
}

export interface Summary {
    balanceCents: number;
    donatedCents: number;
    deliveredCents: number;
    swipes: number;
    dailyRemainingCents: number;
    maxDonationCents: number;
}

export interface Topup {
    id: string;
    method: 'lightning' | 'ecash';
    cents: number;
    sats: number;
    bolt11: string;
    status: 'pending' | 'paid' | 'expired';
}

export interface CharityTotal {
    charityId: string;
    name: string;
    swipes: number;
    cents: number;
    deliveredCents: number;
    lastAt: number;
}
