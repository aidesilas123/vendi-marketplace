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
