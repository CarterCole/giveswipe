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
    minTopupCents: number;
    maxTopupCents: number;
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
