(function(root, factory){
    var helpers = factory();
    if(typeof module !== 'undefined' && module.exports)
        module.exports = helpers;
    if(root)
        root.FreewalletTransactionHelpers = helpers;
}(typeof self !== 'undefined' ? self : this, function(){
    function normalizeMpmaQuantity(quantity, divisible){
        var value = String(quantity).trim(),
            match = /^(\d+)(?:\.(\d+))?$/.exec(value),
            whole,
            fraction;
        if(!match)
            throw new Error('Enter a valid quantity greater than or equal to zero.');
        whole = match[1].replace(/^0+(?=\d)/, '');
        fraction = match[2] || '';
        if(divisible){
            if(fraction.length > 8)
                throw new Error('Divisible quantities may have at most eight decimal places.');
            return whole + '.' + (fraction + '00000000').slice(0, 8);
        }
        if(fraction && !/^0+$/.test(fraction))
            throw new Error('Indivisible quantities must be a whole number.');
        return whole;
    }

    function mpmaQuantityToProtocol(quantity, divisible){
        var normalized = normalizeMpmaQuantity(quantity, divisible);
        var protocolQuantity = divisible ? normalized.replace('.', '') : normalized;
        protocolQuantity = protocolQuantity.replace(/^0+(?=\d)/, '');
        if(protocolQuantity.length > 16 ||
           (protocolQuantity.length === 16 && protocolQuantity > '9007199254740991'))
            throw new Error('Quantity exceeds the maximum safe integer.');
        return protocolQuantity;
    }

    function createLatestRequestGuard(){
        var latest = 0;
        return {
            next: function(){
                latest += 1;
                return latest;
            },
            isCurrent: function(request){
                return request === latest;
            }
        };
    }

    function getIssuanceMetadata(description){
        var lock = !!(description && typeof description === 'object' && description.lock === true),
            value = lock ? description.value : description;
        if(description === 'LOCK')
            return { lock: true, includeDescription: false, description: null };
        return {
            lock: lock,
            includeDescription: value !== null && typeof value !== 'undefined',
            description: value
        };
    }

    return {
        normalizeMpmaQuantity: normalizeMpmaQuantity,
        mpmaQuantityToProtocol: mpmaQuantityToProtocol,
        createLatestRequestGuard: createLatestRequestGuard,
        getIssuanceMetadata: getIssuanceMetadata
    };
}));
