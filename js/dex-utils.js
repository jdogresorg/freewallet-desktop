(function(root){
    'use strict';

    function toProtocolQuantity(amount, divisible){
        var value = String(amount).replace(/,/g, '').trim();
        if(!/^\d+(\.\d+)?$/.test(value))
            return NaN;
        var parts = value.split('.'),
            fraction = parts[1] || '',
            quantity;
        if(divisible){
            if(fraction.length>8)
                return NaN;
            fraction = (fraction + '00000000').slice(0, 8);
            quantity = BigInt(parts[0]) * 100000000n + BigInt(fraction);
        } else {
            if(fraction && !/^0+$/.test(fraction))
                return NaN;
            quantity = BigInt(parts[0]);
        }
        if(quantity > BigInt(Number.MAX_SAFE_INTEGER))
            return NaN;
        return Number(quantity);
    }

    function cacheAssetDivisibility(cache, requestedAsset, info){
        if(!info || !info.asset || typeof info.divisible !== 'boolean')
            return false;
        cache[requestedAsset] = info.divisible;
        cache[info.asset] = info.divisible;
        if(info.asset_longname)
            cache[info.asset_longname] = info.divisible;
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
        toProtocolQuantity: toProtocolQuantity,
        cacheAssetDivisibility: cacheAssetDivisibility,
        getMarketFormats: getMarketFormats,
        claimBtcpay: claimBtcpay,
        completeBtcpay: completeBtcpay,
        getRowCount: getRowCount
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
