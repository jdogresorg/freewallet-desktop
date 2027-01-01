/*
 * FreeWallet Taproot (P2TR) helpers.
 *
 * Uses only the `bitcoinjs6` global (js/bitcoinjs6.min.js, built from vendor-src/).
 * The p2pkh, p2wpkh and P2SH signing paths in freewallet-desktop.js still build their
 * transactions with the older `bitcoinjs` (v4) and bitcore bundles (see util.signer.js).
 *
 * Address scheme: BIP86-style single key. The internal key is the wallet's key at
 * m/0'/0/i (the same key FreeWallet already uses for its 1... and bc1q... addresses,
 * and the path other wallets use for imported Counterwallet passphrases); the output
 * key is that key tweaked with TapTweak and no script tree (BIP341/BIP86).
 */
var FWTaproot = (function(){

    function lib(){
        var g = (typeof window !== 'undefined') ? window : globalThis;
        if(!g.bitcoinjs6)
            throw new Error('Taproot library (bitcoinjs6) is not loaded');
        return g.bitcoinjs6;
    }

    function buf(x){
        var B = lib().Buffer;
        if(typeof x === 'string')
            return B.from(x, 'hex');
        return B.from(x);
    }

    // Map FreeWallet's network names and numbers to a bitcoinjs network
    function getNetwork(network){
        var n = lib().networks;
        if(network=='testnet' || network==2 || network=='testnet4' || network=='testnet3')
            return n.testnet;
        if(network=='regtest')
            return n.regtest;
        return n.bitcoin;
    }

    // Return the 32-byte x-only form of a 33-byte compressed public key
    function toXOnly(pubkey){
        var p = buf(pubkey);
        if(p.length==32)
            return p;
        if(p.length!=33)
            throw new Error('Taproot needs a compressed public key');
        return p.slice(1, 33);
    }

    // BIP341 key tweak with no script tree: t = H_TapTweak(P)
    function tapTweak(internalXOnly, merkleRoot){
        var data = merkleRoot ? lib().Buffer.concat([internalXOnly, buf(merkleRoot)]) : internalXOnly;
        return buf(lib().crypto.taggedHash('TapTweak', data));
    }

    // Build the P2TR payment for a public key (BIP86: key path only)
    function payment(pubkey, network){
        return lib().payments.p2tr({ internalPubkey: toXOnly(pubkey), network: getNetwork(network) });
    }

    // Generate a Taproot address (bc1p / tb1p) from a compressed public key
    function addressFromPubkey(pubkey, network){
        return payment(pubkey, network).address;
    }

    // Return the 34-byte output script (OP_1 <32-byte key>) for a public key
    function outputScriptFromPubkey(pubkey, network){
        return buf(payment(pubkey, network).output);
    }

    // Decode a bech32m witness v1 address; returns {prefix, data} or false
    function decodeTaproot(addr){
        try {
            var d = lib().address.fromBech32(String(addr).trim());
            if(d && d.version===1 && d.data && d.data.length===32)
                return d;
        } catch(e){
        }
        return false;
    }

    // Check if an address is a Taproot address; when a network is given, also check its prefix
    function isTaprootAddress(addr, network){
        var d = decodeTaproot(addr);
        if(!d)
            return false;
        if(typeof network === 'undefined' || network === null)
            return true;
        return d.prefix === getNetwork(network).bech32;
    }

    // Return the output script for any address bitcoinjs6 understands
    function toOutputScript(addr, network){
        return buf(lib().address.toOutputScript(addr, getNetwork(network)));
    }

    // Classify an output script
    function scriptType(script){
        var s = buf(script);
        if(s.length==34 && s[0]==0x51 && s[1]==0x20)
            return 'p2tr';
        if(s.length==22 && s[0]==0x00 && s[1]==0x14)
            return 'p2wpkh';
        if(s.length==25 && s[0]==0x76 && s[1]==0xa9 && s[2]==0x14 && s[23]==0x88 && s[24]==0xac)
            return 'p2pkh';
        return 'other';
    }

    // Derive the tweaked private key that signs for the BIP86 output key
    function tweakPrivateKey(privateKey, pubkey){
        var ecc  = lib().ecc,
            p    = buf(pubkey),
            priv = buf(privateKey);
        // BIP340 keys have even Y; negate the secret when the full key has odd Y
        if(p[0]==0x03)
            priv = buf(ecc.privateNegate(priv));
        var tweaked = ecc.privateAdd(priv, tapTweak(toXOnly(p)));
        if(!tweaked)
            throw new Error('Invalid Taproot key tweak');
        return buf(tweaked);
    }

    // Build {script, value} prevouts for every input of a transaction from raw parent transactions.
    // parents maps txid -> raw hex; each parent's txid is recomputed so a wrong answer cannot slip in.
    function prevoutsFromParents(unsignedHex, parents){
        var L  = lib(),
            tx = L.Transaction.fromHex(unsignedHex),
            cache = {};
        return tx.ins.map(function(input, i){
            var txid = buf(input.hash).reverse().toString('hex'),
                hex  = parents[txid];
            if(!hex)
                throw new Error('Missing previous transaction ' + txid + ' for input #' + i);
            if(!cache[txid]){
                var ptx = L.Transaction.fromHex(hex);
                if(ptx.getId()!==txid)
                    throw new Error('Previous transaction for input #' + i + ' does not hash to ' + txid);
                cache[txid] = ptx;
            }
            var out = cache[txid].outs[input.index];
            if(!out)
                throw new Error('Previous transaction ' + txid + ' has no output ' + input.index);
            return { script: buf(out.script), value: out.value };
        });
    }

    // Return the unique txids an unsigned transaction spends, in input order
    function inputTxids(unsignedHex){
        var tx = lib().Transaction.fromHex(unsignedHex),
            seen = {},
            list = [];
        tx.ins.forEach(function(input){
            var txid = buf(input.hash).reverse().toString('hex');
            if(!seen[txid]){
                seen[txid] = true;
                list.push(txid);
            }
        });
        return list;
    }

    // Default BIP340 auxiliary randomness (fresh 32 bytes per signature)
    function randomAux(){
        var a = new Uint8Array(32);
        var c = (typeof crypto !== 'undefined' && crypto.getRandomValues) ? crypto : null;
        if(!c)
            throw new Error('No secure random source for Taproot signing');
        c.getRandomValues(a);
        return buf(a);
    }

    /*
     * Sign every input of a composed transaction with one key.
     * The composed version, locktime, input order, sequences and outputs are kept
     * exactly: the transaction is parsed and only scriptSig/witness fields are set.
     * Inputs may be the key's P2TR (key path, SIGHASH_DEFAULT), P2WPKH or P2PKH
     * outputs (SIGHASH_ALL); any other input is refused before anything is signed.
     *
     * @param {string} unsignedHex composed transaction
     * @param {Array<{script, value}>} prevouts one per input, in input order
     * @param {string} wif private key
     * @param {string|number} network 'mainnet' | 'testnet'
     * @param {{auxRand?: function(number): Buffer}} [opts] auxRand for test vectors
     * @returns {{hex: string, txid: string, types: string[]}}
     */
    function signTransaction(unsignedHex, prevouts, wif, network, opts){
        opts = opts || {};
        var L       = lib(),
            net     = getNetwork(network),
            tx      = L.Transaction.fromHex(unsignedHex),
            keyPair = L.ECPair.fromWIF(wif, net),
            pubkey  = buf(keyPair.publicKey),
            ALL     = L.Transaction.SIGHASH_ALL,
            DEFAULT = L.Transaction.SIGHASH_DEFAULT;
        if(!keyPair.compressed)
            throw new Error('Taproot signing needs a compressed key');
        if(!prevouts || prevouts.length!==tx.ins.length)
            throw new Error('Taproot signing needs the script and amount of every input');
        var own = {
            p2tr:   outputScriptFromPubkey(pubkey, network),
            p2wpkh: buf(L.payments.p2wpkh({ pubkey: pubkey, network: net }).output),
            p2pkh:  buf(L.payments.p2pkh({ pubkey: pubkey, network: net }).output)
        };
        var scripts = prevouts.map(function(p){ return buf(p.script); }),
            values  = prevouts.map(function(p){
                if(typeof p.value!=='number' || !isFinite(p.value) || p.value<0 || Math.floor(p.value)!==p.value)
                    throw new Error('Invalid input amount');
                return p.value;
            });
        // Classify every input first; refuse the whole transaction if one cannot be signed
        var types = scripts.map(function(s, i){
            var t = scriptType(s);
            if(t=='other' || !s.equals(own[t]))
                throw new Error('Input #' + i + ' spends an output this key does not control (' + t + '); refusing to sign');
            return t;
        });
        var tweaked = types.indexOf('p2tr')!=-1 ? tweakPrivateKey(keyPair.privateKey, pubkey) : null,
            outKey  = own.p2tr.slice(2);
        types.forEach(function(t, i){
            var input = tx.ins[i];
            if(t=='p2tr'){
                var h   = buf(tx.hashForWitnessV1(i, scripts, values, DEFAULT)),
                    aux = opts.auxRand ? buf(opts.auxRand(i)) : randomAux(),
                    sig = buf(L.ecc.signSchnorr(h, tweaked, aux));
                if(!L.ecc.verifySchnorr(h, outKey, sig))
                    throw new Error('Taproot signature check failed on input #' + i);
                input.script  = L.Buffer.alloc(0);
                input.witness = [sig];
            } else if(t=='p2wpkh'){
                var h2   = buf(tx.hashForWitnessV0(i, own.p2pkh, values[i], ALL)),
                    sig2 = L.script.signature.encode(buf(keyPair.sign(h2)), ALL);
                input.script  = L.Buffer.alloc(0);
                input.witness = [buf(sig2), pubkey];
            } else {
                var h3   = buf(tx.hashForSignature(i, own.p2pkh, ALL)),
                    sig3 = L.script.signature.encode(buf(keyPair.sign(h3)), ALL);
                input.script  = buf(L.script.compile([buf(sig3), pubkey]));
                input.witness = [];
            }
        });
        return { hex: tx.toHex(), txid: tx.getId(), types: types };
    }

    // BIP341 tapleaf hash of a script (leaf version 0xc0 unless given)
    function tapleafHash(script, leafVersion){
        var L = lib(),
            s = buf(script),
            v = (typeof leafVersion === 'number') ? leafVersion : 0xc0;
        return buf(L.crypto.taggedHash('TapLeaf', L.Buffer.concat([L.Buffer.from([v]), compactSize(s.length), s])));
    }

    function compactSize(n){
        var B = lib().Buffer;
        if(n < 0xfd)
            return B.from([n]);
        if(n <= 0xffff)
            return B.from([0xfd, n & 0xff, n >> 8]);
        var b = B.alloc(5);
        b[0] = 0xfe;
        b.writeUInt32LE(n, 1);
        return b;
    }

    /*
     * Check and sign the reveal of a Counterparty Taproot envelope (compose with encoding=taproot).
     * The API returns the commit (rawtransaction) and an unsigned reveal (reveal_rawtransaction)
     * spending the commit's P2TR output whose only leaf is the envelope script
     * OP_FALSE OP_IF <data> OP_ENDIF <source x-only key> OP_CHECKSIG. The reveal is signed by
     * the source key on the script path. Everything the API sent is re-derived and checked first.
     *
     * @param {object} env  {revealHex, commitHex (signed), envelopeScript, controlBlock, revealPubkey, lockScript, value}
     * @param {string} wif  source private key
     * @param {string|number} network
     * @param {{auxRand?: function(number): Buffer}} [opts]
     * @returns {{hex: string, txid: string, commitTxid: string, commitVout: number}}
     */
    function signEnvelopeReveal(env, wif, network, opts){
        opts = opts || {};
        var L       = lib(),
            net     = getNetwork(network),
            keyPair = L.ECPair.fromWIF(wif, net),
            pubkey  = buf(keyPair.publicKey),
            script  = buf(env.envelopeScript),
            lock    = buf(env.lockScript),
            value   = env.value,
            want    = buf(env.revealPubkey).toString('hex'),
            xonly   = toXOnly(pubkey),
            secret  = buf(keyPair.privateKey);
        if(!keyPair.compressed)
            throw new Error('Taproot envelope needs a compressed source key');
        // The API uses the source key: the plain key for a Segwit source, the Taproot output key (its witness program) for a Taproot source
        if(want!==xonly.toString('hex')){
            var outKey = outputScriptFromPubkey(pubkey, network).slice(2);
            if(want!==outKey.toString('hex'))
                throw new Error('Envelope reveal key is not this address\'s key');
            xonly  = outKey;
            secret = tweakPrivateKey(secret, pubkey);
        }
        // Envelope must be OP_FALSE OP_IF ... OP_ENDIF <our x-only key> OP_CHECKSIG
        var tail = L.Buffer.concat([L.Buffer.from([0x68, 0x20]), xonly, L.Buffer.from([0xac])]);
        if(script.length < 40 || script[0]!==0x00 || script[1]!==0x63 || !script.slice(script.length - tail.length).equals(tail))
            throw new Error('Envelope script does not have the expected form');
        // Re-derive the commit output and control block from our key and the envelope
        var p = L.payments.p2tr({ internalPubkey: xonly, scriptTree: { output: script }, redeem: { output: script, redeemVersion: 0xc0 }, network: net }),
            controlBlock = buf(p.witness[p.witness.length - 1]);
        if(!buf(p.output).equals(lock))
            throw new Error('Envelope commit output does not match the envelope script');
        if(env.controlBlock && !buf(env.controlBlock).equals(controlBlock))
            throw new Error('Envelope control block does not match');
        // Point the reveal at the signed commit (its txid changes when signing changes the commit, e.g. legacy inputs)
        var commit = L.Transaction.fromHex(env.commitHex),
            reveal = L.Transaction.fromHex(env.revealHex),
            vout   = -1;
        commit.outs.forEach(function(o, i){
            if(vout<0 && buf(o.script).equals(lock) && o.value===value)
                vout = i;
        });
        if(vout<0)
            throw new Error('Signed commit has no envelope output of ' + value + ' sats');
        if(reveal.ins.length!==1)
            throw new Error('Envelope reveal must have exactly one input');
        reveal.ins[0].hash  = buf(commit.getHash());
        reveal.ins[0].index = vout;
        var leaf = tapleafHash(script, 0xc0),
            h    = buf(reveal.hashForWitnessV1(0, [lock], [value], L.Transaction.SIGHASH_DEFAULT, leaf)),
            aux  = opts.auxRand ? buf(opts.auxRand(0)) : randomAux(),
            sig  = buf(L.ecc.signSchnorr(h, secret, aux));
        if(!L.ecc.verifySchnorr(h, xonly, sig))
            throw new Error('Envelope reveal signature check failed');
        reveal.ins[0].script  = L.Buffer.alloc(0);
        reveal.ins[0].witness = [sig, script, controlBlock];
        return { hex: reveal.toHex(), txid: reveal.getId(), commitTxid: commit.getId(), commitVout: vout };
    }

    return {
        tapleafHash: tapleafHash,
        signEnvelopeReveal: signEnvelopeReveal,
        getNetwork: getNetwork,
        toXOnly: toXOnly,
        tapTweak: tapTweak,
        addressFromPubkey: addressFromPubkey,
        outputScriptFromPubkey: outputScriptFromPubkey,
        isTaprootAddress: isTaprootAddress,
        toOutputScript: toOutputScript,
        scriptType: scriptType,
        tweakPrivateKey: tweakPrivateKey,
        prevoutsFromParents: prevoutsFromParents,
        inputTxids: inputTxids,
        signTransaction: signTransaction
    };
})();
