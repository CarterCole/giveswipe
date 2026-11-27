import { SwipeDeck } from '@/components/SwipeDeck';
import { api, formatCents } from '@/lib/api';
import { useGiving } from '@/lib/giving';
import { useFocusEffect, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

export default function HomeScreen() {
    const g = useGiving();
    const router = useRouter();

    useEffect(() => {
        if (!g.notice) return;
        const t = setTimeout(g.clearNotice, 3500);
        return () => clearTimeout(t);
    }, [g.notice, g.clearNotice]);

    // Coming back to this tab picks up charities approved in the meantime.
    // `refresh` is a new function once the donor's token is known. Kept in a
    // ref, that change doesn't count as coming back to the tab.
    const { token, refresh } = g;
    const latestRefresh = useRef(refresh);
    useEffect(() => {
        latestRefresh.current = refresh;
    }, [refresh]);
    const firstFocus = useRef(true);
    useFocusEffect(
        useCallback(() => {
            if (firstFocus.current) firstFocus.current = false;
            else latestRefresh.current();
        }, []),
    );

    const label = formatCents(g.donationCents);
    const canGive = g.availableCents >= g.donationCents;

    // On a demo server a visitor can start with one tap: the faucet mints a test
    // token and it goes through the same redeem path as a pasted one.
    const [starting, setStarting] = useState<string | null>(null);
    const [startError, setStartError] = useState<string | null>(null);
    const tryWithTestEcash = async () => {
        if (!token || starting) return;
        setStartError(null);
        try {
            setStarting('Minting test ecash at the mint…');
            const drip = await api.faucet(token);
            setStarting('Swapping the token into the pool…');
            await api.redeemEcash(token, drip.token);
            await refresh();
        } catch (e) {
            setStartError((e as Error).message);
        } finally {
            setStarting(null);
        }
    };

    let body: React.ReactNode;
    if (g.error && !g.ready) {
        body = (
            <View style={styles.center}>
                <Text style={styles.title}>Offline</Text>
                <Text style={styles.muted}>{g.error}</Text>
                <Pressable style={styles.button} onPress={g.refresh}>
                    <Text style={styles.buttonText}>Try again</Text>
                </Pressable>
            </View>
        );
    } else if (!g.ready) {
        body = <ActivityIndicator style={{ flex: 1 }} />;
    } else if (g.charities.length === 0) {
        body = (
            <View style={styles.center}>
                <Text style={styles.title}>No charities yet</Text>
                <Text style={styles.muted}>Charities appear here after they are approved.</Text>
            </View>
        );
    } else if (!canGive) {
        body = (
            <View style={styles.center}>
                <Text style={styles.title}>Give {label} at a time</Text>
                <Text style={styles.muted}>
                    Add a little once{g.config?.ecash ? ', with Cashu ecash or Lightning' : ''}. Then each right swipe gives{' '}
                    {label} to that charity. We bundle your swipes and pay each charity in one Lightning payment.
                </Text>
                {g.config?.demo?.faucet ? (
                    <>
                        <Pressable
                            accessibilityRole="button"
                            style={[styles.button, starting !== null && styles.disabled]}
                            disabled={starting !== null}
                            onPress={tryWithTestEcash}>
                            <Text style={styles.buttonText}>{starting ?? 'Try it with test ecash'}</Text>
                        </Pressable>
                        <Pressable accessibilityRole="button" onPress={() => router.push('/giving')}>
                            <Text style={styles.link}>or paste your own token</Text>
                        </Pressable>
                        {startError ? <Text style={styles.error}>{startError}</Text> : null}
                    </>
                ) : (
                    <Pressable accessibilityRole="button" style={styles.button} onPress={() => router.push('/giving')}>
                        <Text style={styles.buttonText}>Add funds</Text>
                    </Pressable>
                )}
            </View>
        );
    } else {
        body = (
            <SwipeDeck
                charities={g.charities}
                donationLabel={label}
                onSwipeLeft={() => {}}
                onSwipeRight={(c) => g.give(c)}
            />
        );
    }

    return (
        <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
            <View style={styles.header}>
                <View style={styles.brand}>
                    <Text style={styles.logo}>
                        Give<Text style={{ color: '#e2553d' }}>Swipe</Text>
                    </Text>
                    {g.config?.demo ? <Text style={styles.demoPill}>test sats</Text> : null}
                </View>
                <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Balance ${formatCents(g.availableCents)}. Add funds`}
                    style={styles.balance}
                    onPress={() => router.push('/giving')}>
                    <Text style={styles.balanceText}>{formatCents(g.availableCents)}</Text>
                </Pressable>
            </View>
            {g.notice ? <Text style={styles.notice}>{g.notice}</Text> : null}
            <View style={styles.contentContainer}>{body}</View>
        </SafeAreaView>
    );
}

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: '#fff' },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 20,
        paddingTop: 8,
    },
    brand: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    logo: { fontSize: 24, fontWeight: '800', color: '#1d1a16' },
    demoPill: {
        backgroundColor: '#fdf0d3',
        color: '#8a5a00',
        fontSize: 11,
        fontWeight: '700',
        borderRadius: 999,
        paddingHorizontal: 8,
        paddingVertical: 2,
        overflow: 'hidden',
        textTransform: 'uppercase',
        letterSpacing: 0.5,
    },
    balance: { backgroundColor: '#fdeae6', borderRadius: 999, paddingHorizontal: 14, paddingVertical: 6 },
    balanceText: { color: '#b3361f', fontWeight: '700', fontSize: 16 },
    notice: {
        marginHorizontal: 20,
        marginTop: 8,
        padding: 10,
        borderRadius: 10,
        backgroundColor: '#fdf0d3',
        color: '#8a5a00',
        textAlign: 'center',
    },
    contentContainer: { flex: 1, alignItems: 'center', justifyContent: 'center' },
    center: { alignItems: 'center', paddingHorizontal: 32, gap: 12 },
    title: { fontSize: 24, fontWeight: '800', color: '#1d1a16', textAlign: 'center' },
    muted: { fontSize: 16, color: '#6b645b', textAlign: 'center', lineHeight: 22 },
    button: { backgroundColor: '#e2553d', borderRadius: 999, paddingHorizontal: 24, paddingVertical: 12, marginTop: 8 },
    buttonText: { color: 'white', fontWeight: '700', fontSize: 16 },
    disabled: { opacity: 0.6 },
    link: { color: '#6b645b', fontSize: 14, textDecorationLine: 'underline' },
    error: { color: '#a42b1a', textAlign: 'center' },
});
