import { useCardSize } from '@/hooks/use-card-size';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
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

interface SwipeDeckProps {
    charities: Charity[];
    donationLabel: string;
    onSwipeLeft: (charity: Charity) => void;
    /** Return false when the gift didn't go through; the card comes back instead of leaving. */
    onSwipeRight: (charity: Charity) => boolean | void;
}

export const SwipeDeck = ({ charities, donationLabel, onSwipeLeft, onSwipeRight }: SwipeDeckProps) => {
    const { w, h, frame } = useCardSize();
    const threshold = frame * 0.3;
    const away = frame * 1.5;
    const translateX = useSharedValue(0);
    const translateY = useSharedValue(0);
    const [index, setIndex] = useState(0);
    // The position a swipe has already been counted for. A second press while
    // the card is still flying off must not give twice or skip the next card.
    const decided = useRef(-1);

    // The deck goes round: after the last charity comes the first one again.
    const count = charities.length;
    const current = count ? charities[index % count] : undefined;
    const next = count > 1 ? charities[(index + 1) % count] : undefined;

    // When the list is reloaded (a new array), stay on the charity that was
    // showing, wherever it now sits. The first effect sees the id from before
    // the reload because it runs before the second one records the new one.
    const showing = useRef<string | null>(null);
    useEffect(() => {
        const at = showing.current ? charities.findIndex((c) => c.id === showing.current) : -1;
        if (at < 0) return;
        setIndex((i) => {
            if (i % charities.length === at) return i;
            decided.current = -1;
            return at;
        });
    }, [charities]);
    useEffect(() => {
        showing.current = current?.id ?? null;
    }, [current]);

    // Bring the (new) top card to the middle only once it has been drawn, so the
    // card that just left never flashes back for a frame.
    useLayoutEffect(() => {
        translateX.value = 0;
        translateY.value = 0;
    }, [index, translateX, translateY]);

    const handleSwipeComplete = useCallback(
        (direction: 'left' | 'right') => {
            if (decided.current === index) return;
            if (current) {
                if (direction === 'left') onSwipeLeft(current);
                else if (onSwipeRight(current) === false) {
                    translateX.value = withSpring(0);
                    translateY.value = withSpring(0);
                    return;
                }
            }
            decided.current = index;
            // Say now which card comes up. If the list is replaced in the same
            // update, the effect above must look for that one, not this one.
            showing.current = next?.id ?? current?.id ?? null;
            setIndex((i) => i + 1);
        },
        [current, next, index, onSwipeLeft, onSwipeRight, translateX, translateY],
    );

    const flyOut = useCallback(
        (direction: 'left' | 'right') => {
            // A second press cancels this animation and still runs its callback,
            // with finished false. Only an animation that ran to the end counts.
            translateX.value = withTiming(direction === 'right' ? away : -away, { duration: 220 }, (finished) => {
                if (finished) runOnJS(handleSwipeComplete)(direction);
            });
        },
        [away, handleSwipeComplete, translateX],
    );

    const panGesture = Gesture.Pan()
        .onUpdate((event) => {
            translateX.value = event.translationX;
            translateY.value = event.translationY;
        })
        .onEnd((event) => {
            if (Math.abs(event.translationX) > threshold) {
                const direction = event.translationX > 0 ? 'right' : 'left';
                translateX.value = withTiming(direction === 'right' ? away : -away, { duration: 200 }, (finished) => {
                    if (finished) runOnJS(handleSwipeComplete)(direction);
                });
            } else {
                translateX.value = withSpring(0);
                translateY.value = withSpring(0);
            }
        });

    const animatedStyle = useAnimatedStyle(() => {
        const rotate = interpolate(translateX.value, [-frame / 2, 0, frame / 2], [-15, 0, 15], Extrapolation.CLAMP);
        return {
            transform: [{ translateX: translateX.value }, { translateY: translateY.value }, { rotate: `${rotate}deg` }],
        };
    });

    const giveStampStyle = useAnimatedStyle(() => ({
        opacity: interpolate(translateX.value, [0, threshold], [0, 1], Extrapolation.CLAMP),
    }));
    const passStampStyle = useAnimatedStyle(() => ({
        opacity: interpolate(translateX.value, [-threshold, 0], [1, 0], Extrapolation.CLAMP),
    }));

    const nextCardStyle = useAnimatedStyle(() => ({
        transform: [{ scale: interpolate(Math.abs(translateX.value), [0, frame], [0.95, 1], Extrapolation.CLAMP) }],
        opacity: interpolate(Math.abs(translateX.value), [0, frame], [0.5, 1], Extrapolation.CLAMP),
    }));

    if (!current) return null;

    const size = { width: w, height: h };
    return (
        <View style={styles.container}>
            <View style={size}>
                {next && (
                    <Animated.View style={[styles.cardContainer, size, nextCardStyle]}>
                        <Card charity={next} donationLabel={donationLabel} />
                    </Animated.View>
                )}
                <GestureDetector gesture={panGesture}>
                    <Animated.View style={[styles.cardContainer, styles.top, size, animatedStyle]}>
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
                <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Pass on ${current.name}`}
                    style={[styles.round, styles.pass]}
                    onPress={() => flyOut('left')}>
                    <Text style={styles.roundText}>✕</Text>
                </Pressable>
                <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Give ${donationLabel} to ${current.name}`}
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
    cardContainer: {
        position: 'absolute',
    },
    // In a browser the card is dragged with the mouse: no text selection, a hand cursor.
    top: Platform.select({ web: { userSelect: 'none', cursor: 'grab' } as object, default: {} }),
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
});
