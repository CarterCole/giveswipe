import { DefaultTheme, ThemeProvider } from '@react-navigation/native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { Platform, StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import 'react-native-reanimated';

import { WEB_FRAME_WIDTH } from '@/hooks/use-card-size';
import { GivingProvider } from '@/lib/giving';

export const unstable_settings = {
  anchor: '(tabs)',
};

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={styles.root}>
      <View style={styles.frame}>
        <GivingProvider>
          {/* The screens are drawn light (app.json: userInterfaceStyle light), so the chrome is too. */}
          <ThemeProvider value={DefaultTheme}>
            <Stack>
              <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
            </Stack>
            <StatusBar style="dark" />
          </ThemeProvider>
        </GivingProvider>
      </View>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  // In a browser the app is a phone-width column in the middle of the window.
  root: { flex: 1, backgroundColor: Platform.OS === 'web' ? '#efe9df' : '#fff', alignItems: 'center' },
  frame: {
    flex: 1,
    width: '100%',
    maxWidth: Platform.OS === 'web' ? WEB_FRAME_WIDTH : undefined,
    backgroundColor: '#fff',
    overflow: 'hidden',
  },
});
