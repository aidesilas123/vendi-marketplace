// capacitor.config.ts
import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.vendi.app',
  appName: 'Vendi',
  webDir: 'out',
  server: {
    errorPath: 'error.html'
  },
  plugins: {
    StatusBar: {
      overlaysWebView: true
    },
    SystemBars: {
      style: 'DEFAULT'
    },
    CapacitorUpdater: {
      localApi: 'https://exkclpvilosqexwucmba.supabase.co/functions/v1',
      localApiFiles: 'https://exkclpvilosqexwucmba.supabase.co/functions/v1',
      updateUrl: 'https://exkclpvilosqexwucmba.supabase.co/functions/v1/updates',
      statsUrl: 'https://exkclpvilosqexwucmba.supabase.co/functions/v1/stats',
      channelUrl: 'https://exkclpvilosqexwucmba.supabase.co/functions/v1/channel_self',
      appId: 'com.vendi.app',
      version: '0.0.0',
      defaultChannel: 'production',
      autoUpdate: 'atBackground',
      autoSplashscreen: true
    },
    SplashScreen: {
      launchAutoHide: false
    }
  }
};

export default config;
