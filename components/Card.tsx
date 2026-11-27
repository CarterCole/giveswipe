import { LinearGradient } from 'expo-linear-gradient';
import React from 'react';
import { Dimensions, Image, StyleSheet, Text, View } from 'react-native';
import { Charity } from '../types';

const { width, height } = Dimensions.get('window');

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
    return (
        <View style={styles.card}>
            {charity.imageUrl ? (
                <Image source={{ uri: charity.imageUrl }} style={styles.image} />
            ) : (
                <LinearGradient colors={pick(charity.name)} style={styles.image}>
                    <Text style={styles.initial}>{charity.name.slice(0, 1).toUpperCase()}</Text>
                </LinearGradient>
            )}
            <LinearGradient colors={['transparent', 'rgba(0,0,0,0.85)']} style={styles.gradient}>
                {charity.category ? <Text style={styles.category}>{charity.category.replace('-', ' ')}</Text> : null}
                <Text style={styles.name}>{charity.name}</Text>
                {charity.verifiedDomain ? (
                    <Text style={styles.domain} accessibilityLabel={`Verified website ${charity.verifiedDomain}`}>
                        ✓ {charity.verifiedDomain}
                    </Text>
                ) : null}
                <Text style={styles.mission} numberOfLines={5}>
                    {charity.mission}
                </Text>
                <Text style={styles.hint}>Swipe right to give {donationLabel}</Text>
            </LinearGradient>
        </View>
    );
};

const styles = StyleSheet.create({
    card: {
        width: width * 0.9,
        height: height * 0.62,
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
        fontSize: 180,
        fontWeight: '800',
        marginBottom: 120,
    },
    gradient: {
        position: 'absolute',
        bottom: 0,
        left: 0,
        right: 0,
        paddingHorizontal: 20,
        paddingTop: 80,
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
        fontSize: 30,
        fontWeight: 'bold',
    },
    domain: {
        color: '#9be7b8',
        fontSize: 14,
        fontWeight: '600',
        marginTop: 2,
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
