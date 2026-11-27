import { useCardSize } from '@/hooks/use-card-size';
import { LinearGradient } from 'expo-linear-gradient';
import React, { useEffect, useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import { Charity } from '../types';

// Cards without a photo get a gradient picked from the charity's name.
const FALLBACKS: [string, string][] = [
    ['#f2735c', '#b8326b'],
    ['#2f9e6e', '#1d5f7a'],
    ['#e2a33d', '#c3552a'],
    ['#5b6cf0', '#8a3fd1'],
    ['#2a8fbd', '#2fbfa0'],
];

const pick = (s: string) => FALLBACKS[[...s].reduce((a, c) => a + c.charCodeAt(0), 0) % FALLBACKS.length];

interface CardProps {
    charity: Charity;
    donationLabel: string;
}

export const Card = ({ charity, donationLabel }: CardProps) => {
    const { w, h } = useCardSize();
    // A photo that won't load falls back to the gradient, like a card without one.
    const [broken, setBroken] = useState(false);
    useEffect(() => setBroken(false), [charity.imageUrl]);
    return (
        <View style={[styles.card, { width: w, height: h }]}>
            {charity.imageUrl && !broken ? (
                <Image
                    source={{ uri: charity.imageUrl }}
                    style={styles.image}
                    onError={() => setBroken(true)}
                    accessibilityIgnoresInvertColors
                />
            ) : (
                <LinearGradient colors={pick(charity.name)} style={styles.image}>
                    <Text style={[styles.initial, { fontSize: w * 0.5, marginBottom: h * 0.22 }]}>
                        {charity.name.slice(0, 1).toUpperCase()}
                    </Text>
                </LinearGradient>
            )}
            <LinearGradient colors={['transparent', 'rgba(0,0,0,0.88)']} style={styles.gradient}>
                {charity.category ? <Text style={styles.category}>{charity.category.replace('-', ' ')}</Text> : null}
                <Text style={styles.name}>{charity.name}</Text>
                {charity.verifiedDomain ? (
                    <Text style={styles.domain} accessibilityLabel={`Verified website ${charity.verifiedDomain}`}>
                        ✓ {charity.verifiedDomain}
                    </Text>
                ) : null}
                <Text style={styles.mission} numberOfLines={4}>
                    {charity.mission}
                </Text>
                <Text style={styles.hint}>Swipe right to give {donationLabel}</Text>
            </LinearGradient>
        </View>
    );
};

const styles = StyleSheet.create({
    card: {
        borderRadius: 20,
        overflow: 'hidden',
        backgroundColor: '#222',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.25,
        shadowRadius: 3.84,
        elevation: 5,
    },
    image: {
        width: '100%',
        height: '100%',
        resizeMode: 'cover',
        alignItems: 'center',
        justifyContent: 'center',
    },
    initial: {
        color: 'rgba(255,255,255,0.35)',
        fontWeight: '800',
    },
    gradient: {
        position: 'absolute',
        bottom: 0,
        left: 0,
        right: 0,
        paddingHorizontal: 20,
        paddingTop: 90,
        paddingBottom: 20,
        justifyContent: 'flex-end',
    },
    category: {
        color: 'rgba(255,255,255,0.8)',
        fontSize: 13,
        fontWeight: '700',
        textTransform: 'uppercase',
        letterSpacing: 1,
        marginBottom: 4,
    },
    name: {
        color: 'white',
        fontSize: 28,
        lineHeight: 32,
        fontWeight: 'bold',
    },
    domain: {
        color: '#9be7b8',
        fontSize: 14,
        fontWeight: '600',
        marginTop: 4,
    },
    mission: {
        color: 'white',
        fontSize: 16,
        lineHeight: 22,
        marginTop: 6,
    },
    hint: {
        color: 'rgba(255,255,255,0.7)',
        fontSize: 13,
        marginTop: 12,
    },
});
