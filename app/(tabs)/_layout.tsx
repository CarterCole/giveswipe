import { Tabs } from 'expo-router';
import React from 'react';
import { Platform } from 'react-native';

import { HapticTab } from '@/components/haptic-tab';
import { IconSymbol } from '@/components/ui/icon-symbol';

export default function TabLayout() {
  return (
    <Tabs
      screenOptions={{
        // The screens are light in every system appearance, so the tint doesn't follow it.
        tabBarActiveTintColor: '#e2553d',
        tabBarInactiveTintColor: '#8a8279',
        // A browser has no home indicator to pad for, and the default bar leaves
        // the labels on the window's bottom edge.
        tabBarStyle: Platform.OS === 'web' ? { height: 60, paddingBottom: 8, paddingTop: 4 } : undefined,
        headerShown: false,
        tabBarButton: HapticTab,
      }}>
      <Tabs.Screen
        name="index"
        options={{
          title: 'Swipe',
          tabBarIcon: ({ color }) => <IconSymbol size={28} name="heart.fill" color={color} />,
        }}
      />
      <Tabs.Screen
        name="giving"
        options={{
          title: 'Giving',
          tabBarIcon: ({ color }) => <IconSymbol size={28} name="bolt.fill" color={color} />,
        }}
      />
    </Tabs>
  );
}
