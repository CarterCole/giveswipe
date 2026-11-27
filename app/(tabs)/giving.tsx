import { api, formatCents } from '@/lib/api';
import { useGiving } from '@/lib/giving';
import type { CharityTotal, Topup } from '@/types';
import { useFocusEffect } from 'expo-router';
import React, { useCallback, useEffect, useState } from 'react';
import {
    Keyboard,
    Linking,
    Platform,
    Pressable,
    RefreshControl,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

const AMOUNTS = [100, 500, 1000];

export default function GivingScreen() {
    const g = useGiving();
    const [history, setHistory] = useState<CharityTotal[]>([]);
    const [topup, setTopup] = useState<Topup | null>(null);
    const [working, setWorking] = useState<null | 'invoice' | 'ecash' | 'faucet'>(null);
    const [err, setErr] = useState<string | null>(null);
    const [ecash, setEcash] = useState('');
    const [ecashNote, setEcashNote] = useState<string | null>(null);

    const ecashMint = g.config?.ecash?.mint ?? null;
    const demo = g.config?.demo ?? null;
    const devRail = g.config?.rail === 'mock';
    const threshold = formatCents(g.config?.payoutMinCents ?? 100);
    const feeBps = g.config?.payoutFeeBps ?? 0;
    const feeNote =
        feeBps > 0
            ? ` A small part of each payment (${feeBps / 100}%, or ${g.config?.payoutFeeMinSats ?? 0} sats if that is more) pays the mint's Lightning fees.`
            : '';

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

    // Poll the open invoice until it's paid.
    const pendingId = topup?.status === 'pending' ? topup.id : null;
    const { token, refresh } = g;
    useEffect(() => {
        if (!pendingId || !token) return;
        const t = setInterval(async () => {
            const next = await api.checkTopup(token, pendingId).catch(() => null);
            if (next && next.status !== 'pending') {
                setTopup(next);
                refresh();
            }
        }, 2500);
        return () => clearInterval(t);
    }, [pendingId, token, refresh]);

    const start = async (cents: number) => {
        if (!g.token || working) return;
        setWorking('invoice');
        setErr(null);
        try {
            setTopup(await api.createTopup(g.token, cents));
        } catch (e) {
            setErr((e as Error).message);
        } finally {
            setWorking(null);
        }
    };

    const redeem = async () => {
        // A token copied from a wallet can arrive with spaces, line breaks or a cashu: prefix.
        const pasted = ecash.replace(/\s+/g, '');
        if (!g.token || !pasted || working) return;
        Keyboard.dismiss();
        setWorking('ecash');
        setErr(null);
        setEcashNote(null);
        try {
            const t = await api.redeemEcash(g.token, pasted);
            setEcash('');
            setEcashNote(
                `Added ${formatCents(t.cents)} from ${t.sats.toLocaleString()} sats of ecash` +
                    (t.feeSats > 0 ? ` (the mint kept ${t.feeSats} as its fee).` : '.'),
            );
            await g.refresh();
        } catch (e) {
            setErr((e as Error).message);
        } finally {
            setWorking(null);
        }
    };

    const drip = async () => {
        if (!g.token || working) return;
        setWorking('faucet');
        setErr(null);
        setEcashNote(null);
        try {
            const d = await api.faucet(g.token);
            setEcash(d.token);
            setEcashNote(`Here is a test token for ${d.sats.toLocaleString()} sats. Press Add ecash to spend it.`);
        } catch (e) {
            setErr((e as Error).message);
        } finally {
            setWorking(null);
        }
    };

    const s = g.summary;
    const hasToken = ecash.trim().length > 0;
    return (
        <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
            {/* "handled": with the keyboard up, a tap on Add ecash presses the button instead of only closing the keyboard. */}
            <ScrollView
                contentContainerStyle={styles.scroll}
                keyboardShouldPersistTaps="handled"
                refreshControl={<RefreshControl refreshing={false} onRefresh={load} />}>
                <Text style={styles.h1}>Your giving</Text>
                {demo && (
                    <Text style={styles.demo} accessibilityRole="alert">
                        Demo. This server uses a test mint: the sats are not real and the charities are made up.
                    </Text>
                )}
                <View style={styles.stats}>
                    <Stat value={formatCents(g.availableCents)} label="balance" />
                    <Stat value={formatCents(s?.donatedCents ?? 0)} label={`given in ${s?.swipes ?? 0} swipes`} />
                    <Stat value={formatCents(s?.deliveredCents ?? 0)} label="delivered" />
                </View>
                <Text style={styles.muted}>
                    Swipes are bundled. Each charity gets one Lightning payment once its total reaches {threshold}, and
                    that money shows here as delivered.{feeNote}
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
                            placeholderTextColor="#a8a094"
                            autoCapitalize="none"
                            autoCorrect={false}
                            spellCheck={false}
                            multiline
                            accessibilityLabel="Cashu token"
                        />
                        <Pressable
                            accessibilityRole="button"
                            style={[styles.button, (!hasToken || working !== null) && styles.disabled]}
                            disabled={!hasToken || working !== null}
                            onPress={redeem}>
                            <Text style={styles.buttonText}>{working === 'ecash' ? 'Redeeming…' : 'Add ecash'}</Text>
                        </Pressable>
                        {demo?.faucet && (
                            <Pressable
                                accessibilityRole="button"
                                style={[styles.button, styles.ghost, working !== null && styles.disabled]}
                                disabled={working !== null}
                                onPress={drip}>
                                <Text style={[styles.buttonText, styles.ghostText]}>
                                    {working === 'faucet' ? 'Minting test ecash…' : 'Get test ecash'}
                                </Text>
                            </Pressable>
                        )}
                        {ecashNote && <Text style={styles.ok}>{ecashNote}</Text>}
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
                            accessibilityRole="button"
                            style={styles.button}
                            onPress={() => {
                                const link = `lightning:${topup.bolt11}`;
                                // In a browser, openURL would open a blank tab and never fail.
                                // Going to the link hands it to a wallet if there is one and stays put if not.
                                if (Platform.OS === 'web') globalThis.location.href = link;
                                else
                                    Linking.openURL(link).catch(() =>
                                        setErr('No Lightning wallet found on this device. Copy the invoice above into your wallet.'),
                                    );
                            }}>
                            <Text style={styles.buttonText}>Open in Lightning wallet</Text>
                        </Pressable>
                        {devRail && (
                            <Pressable
                                accessibilityRole="button"
                                style={[styles.button, styles.ghost]}
                                onPress={() => api.devPayTopup(topup.id).catch((e) => setErr((e as Error).message))}>
                                <Text style={[styles.buttonText, styles.ghostText]}>Simulate payment (dev)</Text>
                            </Pressable>
                        )}
                        <Text style={styles.small}>
                            {ecashMint
                                ? 'Waiting for payment… The Cashu mint issued this invoice. Once it is paid, the mint turns it into ecash in the donation pool.'
                                : 'Waiting for payment…'}
                            {demo ? ' On this test mint, invoices pay themselves after a few seconds.' : ''}
                        </Text>
                        <Pressable accessibilityRole="button" onPress={() => setTopup(null)}>
                            <Text style={styles.link}>Cancel</Text>
                        </Pressable>
                    </View>
                ) : (
                    <>
                        {topup?.status === 'paid' && (
                            <Text style={styles.ok}>Added {formatCents(topup.cents)}. Happy swiping!</Text>
                        )}
                        <View style={styles.row}>
                            {AMOUNTS.map((c) => (
                                <Pressable
                                    key={c}
                                    accessibilityRole="button"
                                    accessibilityLabel={`Add ${formatCents(c)}`}
                                    disabled={working !== null}
                                    style={[styles.amount, working !== null && styles.disabled]}
                                    onPress={() => start(c)}>
                                    <Text style={styles.amountText}>{formatCents(c)}</Text>
                                    <Text style={styles.small}>{Math.floor(c / g.donationCents)} swipes</Text>
                                </Pressable>
                            ))}
                        </View>
                    </>
                )}
                {err && (
                    <Text style={styles.error} accessibilityRole="alert">
                        {err}
                    </Text>
                )}

                <Text style={styles.h2}>Where it went</Text>
                {history.length === 0 ? (
                    <Text style={styles.muted}>Swipe right on a charity to start.</Text>
                ) : (
                    history.map((h) => (
                        <View key={h.charityId} style={styles.historyRow}>
                            <View style={{ flex: 1 }}>
                                <Text style={styles.historyName}>{h.name}</Text>
                                <Text style={styles.small}>
                                    {h.swipes} {h.swipes === 1 ? 'swipe' : 'swipes'} · {formatCents(h.deliveredCents)} delivered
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
    demo: {
        backgroundColor: '#fdf0d3',
        color: '#8a5a00',
        borderRadius: 10,
        padding: 10,
        marginBottom: 12,
        fontSize: 13,
        lineHeight: 18,
    },
    ecashCard: { borderWidth: 1, borderColor: '#e2553d' },
    tokenInput: {
        minHeight: 64,
        maxHeight: 120,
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
    small: { color: '#6b645b', fontSize: 13, lineHeight: 18 },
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
    ghostText: { color: '#6b645b' },
    buttonText: { color: 'white', fontWeight: '700', fontSize: 16 },
    link: { color: '#6b645b', textAlign: 'center', textDecorationLine: 'underline', fontSize: 13 },
    ok: { color: '#1f7a4d', fontWeight: '600', lineHeight: 20 },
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
