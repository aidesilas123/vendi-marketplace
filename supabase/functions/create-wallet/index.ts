// supabase/functions/create-wallet/index.ts
//
// Creates the user's wallet. Wallet funding is by Flutterwave checkout
// (flutterwave-wallet-fund-initialize), so no virtual account is created
// here: the wallet row is created with virtual_account_number null and
// the wallet loads fine without one.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });

class HttpError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

    // 1. Who is calling?
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new HttpError('Missing Authorization header', 401);
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(authHeader.replace('Bearer ', ''));
    if (authError || !user) throw new HttpError('Unauthorized access', 401);

    // 2. Already has a wallet? Return it.
    const { data: existingWallet } = await supabase
      .from('wallets')
      .select('*')
      .eq('user_id', user.id)
      .maybeSingle();
    if (existingWallet) return json(existingWallet);

    // 3. Create the wallet with no virtual account. Funding happens
    // through Flutterwave checkout, so virtual_account_number stays null.
    const { data: newWallet, error: dbError } = await supabase
      .from('wallets')
      .insert({
        user_id: user.id,
        balance: 0.0,
        virtual_account_number: null,
        bank_name: null,
        account_name: null,
      })
      .select()
      .single();

    if (dbError) {
      // Two requests raced: the other one won. Hand back the winner instead of failing.
      if ((dbError as { code?: string }).code === '23505') {
        const { data: winner } = await supabase.from('wallets').select('*').eq('user_id', user.id).maybeSingle();
        if (winner) return json(winner);
      }
      throw dbError;
    }

    return json(newWallet);
  } catch (error: any) {
    console.error('Wallet Creation Error:', error);
    const status = error instanceof HttpError ? error.status : 400;
    return json({ error: error?.message ?? 'Could not create wallet' }, status);
  }
});
