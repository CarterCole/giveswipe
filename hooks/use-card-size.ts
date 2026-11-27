import { Platform, useWindowDimensions } from 'react-native';

/** The widest the app gets in a browser, where the window can be any size. */
export const WEB_FRAME_WIDTH = 430;

/**
 * Size of a charity card for the current window. On the web the app sits in a
 * phone-width column, so a wide browser doesn't blow the card up.
 */
export function useCardSize() {
    const { width, height } = useWindowDimensions();
    const frame = Platform.OS === 'web' ? Math.min(width, WEB_FRAME_WIDTH) : width;
    const w = Math.round(frame * 0.9);
    // Leave room for the header, the two round buttons and the tab bar, even in a short window.
    const h = Math.round(Math.max(140, Math.min(height * 0.62, height - 230, w * 1.55)));
    return { w, h, frame };
}
