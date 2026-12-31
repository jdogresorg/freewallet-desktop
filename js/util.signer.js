/*********************************************************************
 * util.signer.js
 *
 * ECDSA signatures for legacy, segwit and P2SH-data transactions.
 *
 * bitcore-lib and bitcoinjs-lib v4 still parse, hash and serialize these
 * transactions. The signature itself comes from bitcoinjs6.ecc
 * (@bitcoinerlab/secp256k1 on @noble/curves), the backend the Taproot
 * code uses: RFC 6979 nonce and low S, the same bytes the older bundles
 * produce (tests/signing-ecdsa.test.cjs).
 ********************************************************************/
var FWSigner = (function(){

    // 64 bytes (r then s) for a 32-byte hash and a 32-byte private key
    function signHash(hash, privateKey){
        var B = bitcoinjs6.Buffer;
        return B.from(bitcoinjs6.ecc.sign(B.from(hash), B.from(privateKey)));
    }

    // Stand-in for a bitcoinjs-lib v4 ECPair where only publicKey, compressed and sign() are read
    // (TransactionBuilder.sign and signP2SHTransaction). netName is 'bitcoin' or 'testnet'.
    // It has no network property: v4 compares that against its own network object by identity.
    function keyPair(wif, netName){
        var pair = bitcoinjs6.ECPair.fromWIF(wif, bitcoinjs6.networks[netName]);
        return {
            compressed: pair.compressed,
            publicKey: pair.publicKey,
            sign: function(hash){
                return signHash(hash, pair.privateKey);
            }
        };
    }

    // Make bitcore-lib's transaction signing (Transaction.sign, through Sighash.sign) use signHash()
    // bitcore signs the sighash as a little-endian number, so its bytes are reversed first
    function installBitcore(bitcore){
        var Sighash   = bitcore.Transaction.Sighash,
            Signature = bitcore.crypto.Signature,
            BN        = bitcore.crypto.BN;
        Sighash.sign = function(transaction, privateKey, sighashType, inputIndex, subscript){
            var hash = bitcoinjs6.Buffer.from(Sighash.sighash(transaction, sighashType, inputIndex, subscript)).reverse(),
                rs   = signHash(hash, privateKey.bn.toBuffer({ size: 32 }));
            return new Signature({
                r: BN.fromBuffer(rs.slice(0, 32)),
                s: BN.fromBuffer(rs.slice(32, 64))
            }).set({ nhashtype: sighashType });
        };
    }

    return {
        signHash: signHash,
        keyPair: keyPair,
        installBitcore: installBitcore
    };
})();

FWSigner.installBitcore(bitcore);
