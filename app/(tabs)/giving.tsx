import { api, formatCents } from '@/lib/api';
import { useGiving } from '@/lib/giving';
import type { CharityTotal, Topup } from '@/types';
import { useFocusEffect } from 'expo-router';
import React, { useCallback, useEffect, useState } from 'react';
import {
    Linking,
    Pressable,
    RefreshControl,
    SafeAreaView,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    View,
} from 'react-native';

const AMOUNTS = [100, 500, 1000];

export default function GivingScreen() {
    const g = useGiving();
    const [history, setHistory] = useState<CharityTotal[]>([]);
    const [topup, setTopup] = useState<Topup | null>(null);
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState<string | null>(null);
    const [devRail, setDevRail] = useState(false);
    const [ecashMint, setEcashMint] = useState<string | null>(null);
    const [ecash, setEcash] = useState('');
    const [ecashDone, setEcashDone] = useState<string | null>(null);

    const load = useCallback(async () => {
        if (!g.token) return;
        await g.flush();
        await g.refresh();
        setHistory(await api.history(g.token).catch(() => []));
    }, [g]);

    useFocusEffect(
        useCallback(() => {
            load();
            // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [g.token]),
    );

    useEffect(() => {
        api.config()
            .then((c) => {
                setDevRail(c.rail === 'mock');
                setEcashMint(c.ecash?.mint ?? null);
            })
            .catch(() => {});
    }, []);

    // Poll the open invoice until it's paid.
    useEffect(() => {
        if (!topup || topup.status !== 'pending' || !g.token) return;
        const t = setInterval(async () => {
            const next = await api.checkTopup(g.token!, topup.id).catch(() => null);
            if (next && next.status !== 'pending') {
                setTopup(next);
                g.refresh();
            }
        }, 2500);
        return () => clearInterval(t);
    }, [topup, g]);

    const start = async (cents: number) => {
        if (!g.token) return;
        setBusy(true);
        setErr(null);
        try {
            setTopup(await api.createTopup(g.token, cents));
        } catch (e) {
            setErr((e as Error).message);
        } finally {
            setBusy(false);
        }
    };

    const redeem = async () => {
        if (!g.token || !ecash.trim()) return;
        setBusy(true);
        setErr(null);
        setEcashDone(null);
        try {
            const t = await api.redeemEcash(g.token, ecash.trim());
            setEcash('');
            setEcashDone(
                `Added ${formatCents(t.cents)} from ${t.sats.toLocaleString()} sats of ecash` +
                    (t.feeSats > 0 ? ` (mint fee ${t.feeSats} sats).` : '.'),
            );
            await g.refresh();
        } catch (e) {
            setErr((e as Error).message);
        } finally {
            setBusy(false);
        }
    };

    const s = g.summary;
    return (
        <SafeAreaView style={styles.container}>
            <ScrollView contentContainerStyle={styles.scroll} refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}>
                <Text style={styles.h1}>Your giving</Text>
                <View style={styles.stats}>
                    <Stat value={formatCents(g.availableCents)} label="balance" />
                    <Stat value={formatCents(s?.donatedCents ?? 0)} label={`given in ${s?.swipes ?? 0} swipes`} />
                    <Stat value={formatCents(s?.deliveredCents ?? 0)} label="delivered" />
                </View>
                <Text style={styles.muted}>
                    Swipes are bundled. Each charity is paid in one Lightning payment once its total reaches $1, and that
                    money shows here as delivered.
                </Text>

                <Text style={styles.h2}>Add funds</Text>
                {ecashMint && (
                    <View style={[styles.card, styles.ecashCard]}>
                        <Text style={styles.cardTitle}>Pay with Cashu ecash</Text>
                        <Text style={styles.small}>
                            Paste a Cashu token from {ecashMint}. GiveSwipe redeems it at the mint straight away, so it can&apos;t
                            be spent twice, and your balance goes up by what it&apos;s worth.
                        </Text>
                        <TextInput
                            style={styles.tokenInput}
                            value={ecash}
                            onChangeText={setEcash}
                            placeholder="cashuB…"
                            autoCapitalize="none"
                            autoCorrect={false}
                            multiline
                            accessibilityLabel="Cashu token"
                        />
                        <Pressable
                            style={[styles.button, (!ecash.trim() || busy) && styles.disabled]}
                            disabled={!ecash.trim() || busy}
                            onPress={redeem}>
                            <Text style={styles.buttonText}>{busy ? 'Redeeming…' : 'Add ecash'}</Text>
                        </Pressable>
                        {ecashDone && <Text style={styles.ok}>{ecashDone}</Text>}
                    </View>
                )}
                {ecashMint && <Text style={styles.h3}>Or pay a Lightning invoice</Text>}
                {topup && topup.status === 'pending' ? (
                    <View style={styles.card}>
                        <Text style={styles.cardTitle}>
                            Pay {formatCents(topup.cents)} ({topup.sats.toLocaleString()} sats)
                        </Text>
                        <Text style={styles.invoice} selectable numberOfLines={3}>
                            {topup.bolt11}
                        </Text>
                        <Pressable
                            style={styles.button}
                            onPress={() =>
                                Linking.openURL(`lightning:${topup.bolt11}`).catch(() =>
                                    setErr('No Lightning wallet found on this device. Copy the invoice above into your wallet.'),
                                )
                            }>
                            <Text style={styles.buttonText}>Open in Lightning wallet</Text>
                        </Pressable>
                        {devRail && (
                            <Pressable style={[styles.button, styles.ghost]} onPress={() => api.devPayTopup(topup.id)}>
                                <Text style={[styles.buttonText, { color: '#6b645b' }]}>Simulate payment (dev)</Text>
                            </Pressable>
                        )}
                        <Text style={styles.small}>
                            {ecashMint
                                ? 'Waiting for payment… The Cashu mint issued this invoice; once paid it becomes ecash in the donation pool.'
                                : 'Waiting for payment…'}
                        </Text>
                    </View>
                ) : (
                    <>
                        {topup?.status === 'paid' && (
                            <Text style={styles.ok}>Added {formatCents(topup.cents)}. Happy swiping!</Text>
                        )}
                        <View style={styles.row}>
                            {AMOUNTS.map((c) => (
                                <Pressable key={c} disabled={busy} style={styles.amount} onPress={() => start(c)}>
                                    <Text style={styles.amountText}>{formatCents(c)}</Text>
                                    <Text style={styles.small}>{Math.floor(c / g.donationCents)} swipes</Text>
                                </Pressable>
                            ))}
                        </View>
                    </>
                )}
                {err && <Text style={styles.error}>{err}</Text>}

                <Text style={styles.h2}>Where it went</Text>
                {history.length === 0 ? (
                    <Text style={styles.muted}>Swipe right on a charity to start.</Text>
                ) : (
                    history.map((h) => (
                        <View key={h.charityId} style={styles.historyRow}>
                            <View style={{ flex: 1 }}>
                                <Text style={styles.historyName}>{h.name}</Text>
                                <Text style={styles.small}>
                                    {h.swipes} swipes · {formatCents(h.deliveredCents)} delivered
                                </Text>
                            </View>
                            <Text style={styles.historyAmount}>{formatCents(h.cents)}</Text>
                        </View>
                    ))
                )}
            </ScrollView>
        </SafeAreaView>
    );
}

function Stat({ value, label }: { value: string; label: string }) {
    return (
        <View style={styles.stat}>
            <Text style={styles.statValue}>{value}</Text>
            <Text style={styles.small}>{label}</Text>
        </View>
    );
}

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: '#fff' },
    scroll: { padding: 20, paddingBottom: 48 },
    h1: { fontSize: 30, fontWeight: '800', color: '#1d1a16', marginBottom: 16 },
    h2: { fontSize: 20, fontWeight: '800', color: '#1d1a16', marginTop: 28, marginBottom: 12 },
    h3: { fontSize: 15, fontWeight: '700', color: '#6b645b', marginTop: 18, marginBottom: 10 },
    ecashCard: { borderWidth: 1, borderColor: '#e2553d' },
    tokenInput: {
        minHeight: 64,
        borderWidth: 1,
        borderColor: '#e7e0d5',
        borderRadius: 10,
        padding: 10,
        fontFamily: 'Menlo',
        fontSize: 12,
        color: '#1d1a16',
        backgroundColor: '#fff',
    },
    disabled: { opacity: 0.5 },
    stats: { flexDirection: 'row', gap: 10, marginBottom: 12 },
    stat: { flex: 1, backgroundColor: '#fbf8f3', borderRadius: 14, padding: 12 },
    statValue: { fontSize: 20, fontWeight: '800', color: '#1d1a16' },
    muted: { color: '#6b645b', fontSize: 15, lineHeight: 21 },
    small: { color: '#6b645b', fontSize: 13 },
    row: { flexDirection: 'row', gap: 10 },
    amount: {
        flex: 1,
        borderWidth: 1,
        borderColor: '#e7e0d5',
        borderRadius: 14,
        paddingVertical: 14,
        alignItems: 'center',
    },
    amountText: { fontSize: 20, fontWeight: '800', color: '#e2553d' },
    card: { backgroundColor: '#fbf8f3', borderRadius: 14, padding: 16, gap: 10 },
    cardTitle: { fontSize: 17, fontWeight: '700', color: '#1d1a16' },
    invoice: { fontFamily: 'Menlo', fontSize: 12, color: '#6b645b' },
    button: { backgroundColor: '#e2553d', borderRadius: 999, paddingVertical: 12, alignItems: 'center' },
    ghost: { backgroundColor: 'transparent', borderWidth: 1, borderColor: '#e7e0d5' },
    buttonText: { color: 'white', fontWeight: '700', fontSize: 16 },
    ok: { color: '#1f7a4d', marginBottom: 10, fontWeight: '600' },
    error: { color: '#a42b1a', marginTop: 10 },
    historyRow: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingVertical: 12,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: '#e7e0d5',
    },
    historyName: { fontSize: 16, fontWeight: '600', color: '#1d1a16' },
    historyAmount: { fontSize: 16, fontWeight: '700', color: '#1d1a16' },
});
