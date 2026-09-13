import 'react-native-url-polyfill/auto';

import AsyncStorage from '@react-native-async-storage/async-storage';
import {createClient} from '@supabase/supabase-js';

// This is the publishable client key. RLS protects data; no service-role or
// Firebase administrative credential is bundled in the application.
export const supabase = createClient(
  'https://jrlktsojqxjtnlsbrtjf.supabase.co',
  'sb_publishable_C9Qt47Wi9GG8YYRXBp8aKA_j6-8NCy_',
  {
    auth: {
      storage: AsyncStorage,
      autoRefreshToken: true,
      persistSession: true,
      detectSessionInUrl: false,
    },
  },
);
