(function(root){
    'use strict';

    function normalizeAssetAmount(amount, divisible){
        var value = String(amount).replace(/,/g, '').trim();
        if(!/^\d+(\.\d+)?$/.test(value))
            return null;
        var parts = value.split('.'),
            whole = parts[0].replace(/^0+(?=\d)/, ''),
            fraction = parts[1] || '';
        if(divisible){
            if(fraction.length>8)
                return null;
            fraction = (fraction + '00000000').slice(0, 8);
            return whole + '.' + fraction;
        }
        if(fraction && !/^0+$/.test(fraction))
            return null;
        return whole;
    }

    function toProtocolQuantity(amount, divisible){
        var normalized = normalizeAssetAmount(amount, divisible),
            protocol;
        if(normalized===null)
            return NaN;
        protocol = BigInt(divisible ? normalized.replace('.', '') : normalized);
        if(protocol <= BigInt(Number.MAX_SAFE_INTEGER))
            return Number(protocol);
        return protocol.toString();
    }

    function cacheAssetDivisibility(cache, requestedAsset, info){
        if(!info || !info.asset || typeof info.divisible !== 'boolean')
            return false;
        // Keep BTC and XCP divisible (explorers report BTC as indivisible, which blocks BTC-priced DEX orders)
        var divisible = (info.asset==='BTC' || info.asset==='XCP') ? true : info.divisible;
        cache[requestedAsset] = divisible;
        cache[info.asset] = divisible;
        if(info.asset_longname)
            cache[info.asset_longname] = divisible;
        return true;
    }

    function getMarketFormats(market, cache){
        var assets = String(market).split('/');
        if(assets.length!=2 || typeof cache[assets[0]] !== 'boolean' || typeof cache[assets[1]] !== 'boolean')
            return null;
        return {
            amount: cache[assets[0]] ? '0,0.00000000' : '0,0',
            total: cache[assets[1]] ? '0,0.00000000' : '0,0',
            price: '0,0.00000000'
        };
    }

    function getBtcpayKey(network, match){
        var hashes = [match.tx0_hash, match.tx1_hash].sort();
        return network + ':' + hashes[0] + ':' + hashes[1];
    }

    function claimBtcpay(inFlight, network, match){
        var key = getBtcpayKey(network, match);
        if(inFlight[key])
            return false;
        inFlight[key] = true;
        return true;
    }

    function completeBtcpay(inFlight, network, match){
        var key = getBtcpayKey(network, match);
        if(!inFlight[key])
            return false;
        delete inFlight[key];
        return true;
    }

    function getRowCount(height, offset, row){
        var rows = parseInt((height - offset) / row);
        if(!isFinite(rows))
            return null;
        return Math.max(rows, 5);
    }

    root.FreeWalletDex = {
        normalizeAssetAmount: normalizeAssetAmount,
        toProtocolQuantity: toProtocolQuantity,
        cacheAssetDivisibility: cacheAssetDivisibility,
        getMarketFormats: getMarketFormats,
        claimBtcpay: claimBtcpay,
        completeBtcpay: completeBtcpay,
        getRowCount: getRowCount
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
