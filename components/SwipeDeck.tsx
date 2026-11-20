import React, { useCallback, useState } from 'react';
import { Dimensions, Pressable, StyleSheet, Text, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
    Extrapolation,
    interpolate,
    runOnJS,
    useAnimatedStyle,
    useSharedValue,
    withSpring,
    withTiming,
} from 'react-native-reanimated';
import { Charity } from '../types';
import { Card } from './Card';

const { width, height } = Dimensions.get('window');
const SWIPE_THRESHOLD = width * 0.3;

interface SwipeDeckProps {
    charities: Charity[];
    donationLabel: string;
    onSwipeLeft: (charity: Charity) => void;
    onSwipeRight: (charity: Charity) => void;
}

export const SwipeDeck = ({ charities, donationLabel, onSwipeLeft, onSwipeRight }: SwipeDeckProps) => {
    const translateX = useSharedValue(0);
    const translateY = useSharedValue(0);
    const [currentIndex, setCurrentIndex] = useState(0);

    const current = charities[currentIndex];
    const next = charities[currentIndex + 1];

    const handleSwipeComplete = useCallback(
        (direction: 'left' | 'right') => {
            const charity = charities[currentIndex];
            if (charity) {
                if (direction === 'left') onSwipeLeft(charity);
                else onSwipeRight(charity);
            }
            translateX.value = 0;
            translateY.value = 0;
            setCurrentIndex((prev) => prev + 1);
        },
        [currentIndex, charities, onSwipeLeft, onSwipeRight, translateX, translateY],
    );

    const flyOut = useCallback(
        (direction: 'left' | 'right') => {
            const targetX = direction === 'right' ? width * 1.5 : -width * 1.5;
            translateX.value = withTiming(targetX, { duration: 220 }, () => {
                runOnJS(handleSwipeComplete)(direction);
            });
        },
        [handleSwipeComplete, translateX],
    );

    const panGesture = Gesture.Pan()
        .onUpdate((event) => {
            translateX.value = event.translationX;
            translateY.value = event.translationY;
        })
        .onEnd((event) => {
            if (Math.abs(event.translationX) > SWIPE_THRESHOLD) {
                const direction = event.translationX > 0 ? 'right' : 'left';
                const targetX = direction === 'right' ? width * 1.5 : -width * 1.5;
                translateX.value = withTiming(targetX, { duration: 200 }, () => {
                    runOnJS(handleSwipeComplete)(direction);
                });
            } else {
                translateX.value = withSpring(0);
                translateY.value = withSpring(0);
            }
        });

    const animatedStyle = useAnimatedStyle(() => {
        const rotate = interpolate(translateX.value, [-width / 2, 0, width / 2], [-15, 0, 15], Extrapolation.CLAMP);
        return {
            transform: [{ translateX: translateX.value }, { translateY: translateY.value }, { rotate: `${rotate}deg` }],
        };
    });

    const giveStampStyle = useAnimatedStyle(() => ({
        opacity: interpolate(translateX.value, [0, SWIPE_THRESHOLD], [0, 1], Extrapolation.CLAMP),
    }));
    const passStampStyle = useAnimatedStyle(() => ({
        opacity: interpolate(translateX.value, [-SWIPE_THRESHOLD, 0], [1, 0], Extrapolation.CLAMP),
    }));

    const nextCardStyle = useAnimatedStyle(() => ({
        transform: [{ scale: interpolate(Math.abs(translateX.value), [0, width], [0.95, 1], Extrapolation.CLAMP) }],
        opacity: interpolate(Math.abs(translateX.value), [0, width], [0.5, 1], Extrapolation.CLAMP),
    }));

    if (!current) {
        return (
            <View style={styles.container}>
                <View style={styles.noMoreCards}>
                    <Text style={styles.noMoreText}>You&apos;ve seen every charity</Text>
                    {charities.length > 0 && (
                        <Pressable style={styles.again} onPress={() => setCurrentIndex(0)}>
                            <Text style={styles.againText}>Start over</Text>
                        </Pressable>
                    )}
                </View>
            </View>
        );
    }

    return (
        <View style={styles.container}>
            <View style={styles.deck}>
                {next && (
                    <Animated.View style={[styles.cardContainer, nextCardStyle]}>
                        <Card charity={next} donationLabel={donationLabel} />
                    </Animated.View>
                )}
                <GestureDetector gesture={panGesture}>
                    <Animated.View style={[styles.cardContainer, animatedStyle]}>
                        <Card charity={current} donationLabel={donationLabel} />
                        <Animated.View style={[styles.stamp, styles.giveStamp, giveStampStyle]}>
                            <Text style={[styles.stampText, { color: '#3ddc84' }]}>GIVE {donationLabel}</Text>
                        </Animated.View>
                        <Animated.View style={[styles.stamp, styles.passStamp, passStampStyle]}>
                            <Text style={[styles.stampText, { color: '#ff6b5b' }]}>PASS</Text>
                        </Animated.View>
                    </Animated.View>
                </GestureDetector>
            </View>
            <View style={styles.buttons}>
                <Pressable accessibilityLabel="Pass" style={[styles.round, styles.pass]} onPress={() => flyOut('left')}>
                    <Text style={styles.roundText}>✕</Text>
                </Pressable>
                <Pressable
                    accessibilityLabel={`Give ${donationLabel}`}
                    style={[styles.round, styles.give]}
                    onPress={() => flyOut('right')}>
                    <Text style={[styles.roundText, { color: 'white' }]}>♥</Text>
                </Pressable>
            </View>
        </View>
    );
};

const styles = StyleSheet.create({
    container: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
    deck: {
        width: width * 0.9,
        height: height * 0.62,
    },
    cardContainer: {
        position: 'absolute',
        width: width * 0.9,
        height: height * 0.62,
    },
    stamp: {
        position: 'absolute',
        top: 40,
        borderWidth: 4,
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: 4,
    },
    giveStamp: { left: 24, borderColor: '#3ddc84', transform: [{ rotate: '-14deg' }] },
    passStamp: { right: 24, borderColor: '#ff6b5b', transform: [{ rotate: '14deg' }] },
    stampText: { fontSize: 30, fontWeight: '900', letterSpacing: 1 },
    buttons: {
        flexDirection: 'row',
        gap: 36,
        marginTop: 20,
    },
    round: {
        width: 64,
        height: 64,
        borderRadius: 32,
        alignItems: 'center',
        justifyContent: 'center',
        shadowColor: '#000',
        shadowOpacity: 0.15,
        shadowRadius: 6,
        shadowOffset: { width: 0, height: 2 },
        elevation: 3,
    },
    pass: { backgroundColor: 'white' },
    give: { backgroundColor: '#e2553d' },
    roundText: { fontSize: 28, color: '#e2553d' },
    noMoreCards: {
        width: width * 0.9,
        height: height * 0.62,
        backgroundColor: '#f0f0f0',
        borderRadius: 20,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 16,
    },
    noMoreText: {
        fontSize: 22,
        fontWeight: 'bold',
        color: '#333',
    },
    again: {
        backgroundColor: '#e2553d',
        borderRadius: 999,
        paddingHorizontal: 20,
        paddingVertical: 10,
    },
    againText: { color: 'white', fontWeight: '700' },
});
