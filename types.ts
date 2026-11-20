export interface Charity {
    id: string;
    name: string;
    mission: string;
    website: string;
    category: string | null;
    imageUrl: string | null;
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
